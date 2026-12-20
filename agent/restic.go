package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

var credentialFileRefRE = regexp.MustCompile(`\{\{credentialFile:([^}]+)\}\}`)

// substituteCredentialPaths replaces {{credentialFile:NAME}} tokens in restic
// args with the on-disk path of that credential file (mirrors the server).
func substituteCredentialPaths(args []string, paths map[string]string) []string {
	out := make([]string, len(args))
	for i, a := range args {
		out[i] = credentialFileRefRE.ReplaceAllStringFunc(a, func(m string) string {
			name := credentialFileRefRE.FindStringSubmatch(m)[1]
			if p, ok := paths[name]; ok {
				return p
			}
			return m
		})
	}
	return out
}

// defaultStopGrace is how long restic may take to wind down after a cancel
// (SIGINT / CTRL_BREAK: it removes its repository lock) before it is killed.
const defaultStopGrace = 30 * time.Second

// resticRunner executes restic on the agent host, mirroring the server executor.
type resticRunner struct {
	binary    string
	cacheDir  string
	stopGrace time.Duration
}

func newResticRunner() *resticRunner {
	bin := os.Getenv("RESTIC_BINARY")
	if bin == "" {
		bin = defaultResticBinary()
	}
	cache := os.Getenv("RESTIC_CACHE_DIR")
	if cache == "" {
		cache = defaultCacheDir()
	}
	return &resticRunner{binary: bin, cacheDir: cache, stopGrace: defaultStopGrace}
}

// defaultResticBinary prefers the restic the agent manages in its install
// directory (the server's bundled build, see managedResticPath) and otherwise
// uses the host's restic from PATH.
func defaultResticBinary() string {
	if p := managedResticPath(); fileExists(p) {
		return p
	}
	return "restic"
}

// defaultCacheDir keeps restic's cache in the install directory on Windows
// (the service's temp directory is the system's) and in the temp dir elsewhere.
func defaultCacheDir() string {
	if runtime.GOOS == "windows" {
		return filepath.Join(installDir(), "cache")
	}
	return filepath.Join(os.TempDir(), "amber-restic-cache")
}

func fileExists(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && !fi.IsDir()
}

// prepareEnv builds the process environment and writes credential files. It
// returns the env plus a map of credential filename -> on-disk path, used to
// resolve {{credentialFile:...}} placeholders in ExtraArgs.
func (r *resticRunner) prepareEnv(t *Task, workDir string) ([]string, map[string]string, error) {
	env := os.Environ()
	env = append(env,
		"RESTIC_REPOSITORY="+t.Repository,
		"RESTIC_PASSWORD="+t.Password,
		"RESTIC_CACHE_DIR="+r.cacheDir,
		// One status line per second is all the progress report needs; the
		// default (60/s) only burns CPU and log space.
		"RESTIC_PROGRESS_FPS=1",
	)
	for k, v := range t.Env {
		env = append(env, k+"="+v)
	}
	paths := make(map[string]string, len(t.CredentialFiles))
	for _, f := range t.CredentialFiles {
		fp := filepath.Join(workDir, f.Filename)
		if err := os.WriteFile(fp, []byte(f.Content), 0o600); err != nil {
			return nil, nil, err
		}
		paths[f.Filename] = fp
		// Files referenced only by path (e.g. an SSH key) carry no env var.
		if f.EnvVar != "" {
			env = append(env, f.EnvVar+"="+fp)
		}
	}
	return env, paths, nil
}

// run executes restic with the given args, streaming JSON stdout lines to onLine.
// Cancelling ctx interrupts restic (SIGINT, CTRL_BREAK on Windows, so it
// releases its repository lock)
// and kills it if it hasn't exited after stopGrace; callers tell a cancel apart
// from a failure by ctx.Err().
func (r *resticRunner) run(ctx context.Context, t *Task, args []string, onLine func(map[string]any), onLog func(string)) (int, error) {
	code, _, err := r.runCapture(ctx, t, args, onLine, onLog)
	return code, err
}

// runCapture is run that also returns why restic failed: its last fatal
// error (the exit_error message, or a "Fatal: …" line), else its last line on
// stderr — "" when it printed none.
func (r *resticRunner) runCapture(ctx context.Context, t *Task, args []string, onLine func(map[string]any), onLog func(string)) (int, string, error) {
	workDir, err := os.MkdirTemp(tempBaseDir(), "amber-restic-")
	if err != nil {
		return -1, "", err
	}
	defer os.RemoveAll(workDir)

	env, credPaths, err := r.prepareEnv(t, workDir)
	if err != nil {
		return -1, "", err
	}
	os.MkdirAll(r.cacheDir, 0o700)

	// Global options (e.g. sftp.command) must precede the subcommand.
	extraArgs := substituteCredentialPaths(t.ExtraArgs, credPaths)
	fullArgs := append(append([]string{}, extraArgs...), args...)
	cmd := exec.CommandContext(ctx, r.binary, fullArgs...)
	cmd.Env = env
	prepareResticCmd(cmd)
	cmd.WaitDelay = r.stopGrace
	// Output goes through in-process pipes rather than StdoutPipe: exec then
	// copies it itself, so Wait returns only once all output (e.g. restic's
	// final "Fatal: …" line) is through, and WaitDelay also bounds a child
	// process (such as sftp's ssh) that keeps the stream open after a kill.
	stdout, stdoutW := io.Pipe()
	stderr, stderrW := io.Pipe()
	cmd.Stdout = stdoutW
	cmd.Stderr = stderrW
	if err := cmd.Start(); err != nil {
		return -1, "", err
	}

	var readers sync.WaitGroup
	readers.Add(2)
	// Both streams feed the same log; callers append to a plain strings.Builder.
	var logMu sync.Mutex
	var fatal, lastLine string
	logLine := func(line string) {
		logMu.Lock()
		defer logMu.Unlock()
		if strings.TrimSpace(line) != "" {
			lastLine = line
		}
		if strings.HasPrefix(line, "Fatal: ") {
			fatal = line
		}
		if onLog != nil {
			onLog(line)
		}
	}
	// exitError records restic's final error (restic --json, >= 0.17).
	exitError := func(obj map[string]any) (string, bool) {
		if obj["message_type"] != "exit_error" {
			return "", false
		}
		msg, _ := obj["message"].(string)
		logMu.Lock()
		fatal = msg
		logMu.Unlock()
		return msg, true
	}
	go func() {
		defer readers.Done()
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 1024*1024), 8*1024*1024)
		for sc.Scan() {
			line := sc.Text()
			var obj map[string]any
			if json.Unmarshal([]byte(line), &obj) == nil {
				if msg, ok := exitError(obj); ok {
					logLine(msg)
				} else if onLine != nil {
					onLine(obj)
				}
			} else {
				logLine(line)
			}
		}
		// A scanner stops at an over-long line; keep draining so restic can't block.
		io.Copy(io.Discard, stdout)
	}()
	go func() {
		defer readers.Done()
		sc := bufio.NewScanner(stderr)
		sc.Buffer(make([]byte, 64*1024), 1024*1024)
		for sc.Scan() {
			line := sc.Text()
			// restic --json reports errors as JSON on stderr; log them readably.
			var obj map[string]any
			if strings.HasPrefix(line, "{") && json.Unmarshal([]byte(line), &obj) == nil {
				if msg, ok := exitError(obj); ok {
					logLine(msg)
					continue
				}
				if text := resticErrorLine(obj); text != "" {
					logLine(text)
					continue
				}
			}
			logLine(line)
		}
		io.Copy(io.Discard, stderr)
	}()

	err = cmd.Wait()
	stdoutW.Close()
	stderrW.Close()
	readers.Wait()
	failure := strings.TrimSpace(strings.TrimPrefix(fatal, "Fatal: "))
	if failure == "" {
		failure = strings.TrimSpace(lastLine)
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return exitErr.ExitCode(), failure, nil
	}
	if err != nil {
		return -1, failure, err
	}
	return 0, failure, nil
}

// resticErrorLine renders a `{"message_type":"error",…}` line of restic --json
// as text ("" for anything else).
func resticErrorLine(obj map[string]any) string {
	if obj["message_type"] != "error" {
		return ""
	}
	msg := ""
	if e, ok := obj["error"].(map[string]any); ok {
		msg, _ = e["message"].(string)
	}
	item, _ := obj["item"].(string)
	during, _ := obj["during"].(string)
	var b strings.Builder
	b.WriteString("error")
	if during != "" {
		b.WriteString(" (" + during + ")")
	}
	if item != "" {
		b.WriteString(": " + item)
	}
	if msg != "" {
		b.WriteString(": " + msg)
	}
	return b.String()
}

// resticError describes a failed restic command by restic's own error rather
// than a bare exit code.
func resticError(what string, code int, err error, failure string) error {
	switch {
	case err != nil:
		return fmt.Errorf("%s failed: %w", what, err)
	case failure != "":
		return fmt.Errorf("%s exited %d: %s", what, code, failure)
	default:
		return fmt.Errorf("%s exited %d", what, code)
	}
}

// initLocks serializes ensureInitialized per repository: Proxmox guests are
// backed up concurrently, and two `restic init` racing on a new repository
// leave its config and keys under different master keys.
var initLocks sync.Map // repository → *sync.Mutex

// resticExitNoRepository is restic's exit code for "repository does not
// exist" (restic >= 0.17).
const resticExitNoRepository = 10

// ensureInitialized opens the repository and creates it only when restic
// says it does not exist and the server has never known it to (a target that
// is not mounted must not get a fresh, empty repository). restic's output
// goes to appendLog (may be nil).
func (r *resticRunner) ensureInitialized(ctx context.Context, t *Task, appendLog func(string)) error {
	mu, _ := initLocks.LoadOrStore(t.Repository, &sync.Mutex{})
	mu.(*sync.Mutex).Lock()
	defer mu.(*sync.Mutex).Unlock()

	code, failure, err := r.runCapture(ctx, t, []string{"cat", "config"}, nil, appendLog)
	if err != nil {
		return fmt.Errorf("opening the repository: %w", err)
	}
	switch {
	case code == 0:
		return nil
	case code != resticExitNoRepository:
		// An unreachable backend is the common case on a remote target; say
		// so first instead of burying it under restic's retry chatter.
		if addr, reason, ok := unreachableBackend(failure); ok {
			return fmt.Errorf("cannot reach the repository server %s (%s): check the network or VPN between "+
				"this host and the target. restic: %s", addr, reason, failure)
		}
		err := resticError("opening the repository (restic cat config)", code, nil, failure)
		// restic before 0.17 has no exit code for a missing repository, so a
		// new one is never created automatically with it.
		if code == 1 && strings.Contains(failure, "unable to open config file") {
			err = fmt.Errorf("%w (if this is a new repository: restic older than 0.17 cannot report a missing "+
				"repository, so Amber does not create it; update restic or run restic init once)", err)
		}
		return err
	case t.RepoInitialized:
		return fmt.Errorf("Repository not found at %s — is the target mounted and reachable? "+
			"Amber does not re-create a repository that already held backups.", redactRepository(t.Repository))
	}
	if appendLog != nil {
		appendLog("the repository does not exist yet, initialising it")
	}
	code, failure, err = r.runCapture(ctx, t, []string{"init"}, nil, appendLog)
	if err == nil && code == 0 {
		return nil
	}
	// Another host may have initialized it meanwhile.
	if again, err := r.run(ctx, t, []string{"cat", "config"}, nil, nil); err == nil && again == 0 {
		return nil
	}
	return resticError("restic init", code, err, failure)
}

var (
	dialErrRE   = regexp.MustCompile(`(?m)dial (?:tcp|udp)[46]? ([^\s:]+(?::\d+)?|\[[^\]]+\](?::\d+)?): (?:connect: )?([^"(]+?)(?:\s*\(|"|$)`)
	lookupErrRE = regexp.MustCompile(`lookup ([^\s:]+)(?: on [^\s]+)?: (no such host|server misbehaving|i/o timeout)`)
)

// unreachableBackend recognises restic failing to connect to its backend
// (rest, s3, sftp, …) and returns the address and the network error.
func unreachableBackend(failure string) (addr, reason string, ok bool) {
	if m := dialErrRE.FindStringSubmatch(failure); m != nil {
		return m[1], strings.TrimSpace(m[2]), true
	}
	if m := lookupErrRE.FindStringSubmatch(failure); m != nil {
		return m[1], m[2], true
	}
	return "", "", false
}

var repoUserinfoRE = regexp.MustCompile(`://[^/@\s]*@`)

// redactRepository hides credentials in a repository URL (rest:https://u:p@…).
func redactRepository(repo string) string {
	return repoUserinfoRE.ReplaceAllString(repo, "://***@")
}

func backupArgs(t *Task) []string {
	args := []string{"backup", "--json"}
	o := t.Options
	if o != nil {
		for _, tag := range o.Tags {
			args = append(args, "--tag", tag)
		}
		for _, e := range o.Exclude {
			args = append(args, "--exclude", e)
		}
		for _, e := range o.IExclude {
			args = append(args, "--iexclude", e)
		}
		if o.OneFileSystem {
			args = append(args, "--one-file-system")
		}
		if o.ExcludeCaches {
			args = append(args, "--exclude-caches")
		}
		if o.ExcludeLargerThan != "" {
			args = append(args, "--exclude-larger-than", o.ExcludeLargerThan)
		}
		if o.Compression != "" {
			args = append(args, "--compression", o.Compression)
		}
		if o.ReadConcurrency > 0 {
			args = append(args, "--read-concurrency", strconv.Itoa(o.ReadConcurrency))
		}
		// Read from a VSS snapshot so open/locked files are backed up
		// consistently. Only Windows has it; elsewhere the option is ignored.
		if o.UseFsSnapshot && supportsFsSnapshot() {
			args = append(args, "--use-fs-snapshot")
		}
	}
	// `--` terminates option parsing: a source path beginning with `-` is then
	// treated as a path, never as a restic flag (e.g. --password-command=…).
	args = append(args, "--")
	args = append(args, t.Paths...)
	return args
}

func forgetArgs(ret *Retention) []string {
	args := []string{"forget", "--json"}
	addInt := func(flag string, v *int) {
		if v != nil {
			args = append(args, flag, strconv.Itoa(*v))
		}
	}
	addInt("--keep-last", ret.KeepLast)
	addInt("--keep-hourly", ret.KeepHourly)
	addInt("--keep-daily", ret.KeepDaily)
	addInt("--keep-weekly", ret.KeepWeekly)
	addInt("--keep-monthly", ret.KeepMonthly)
	addInt("--keep-yearly", ret.KeepYearly)
	if ret.KeepWithin != "" {
		args = append(args, "--keep-within", ret.KeepWithin)
	}
	for _, tag := range ret.KeepTags {
		args = append(args, "--keep-tag", tag)
	}
	// Never --prune here: the prune runs afterwards as a separate step with
	// its own timing and outcome (see runPrune).
	return args
}

func restoreArgs(t *Task) []string {
	return restoreArgsFor(t.SnapshotID, t.TargetPath, restoreIncludes(t), t.RestoreOptions)
}

// restoreIncludes are the paths a restore is limited to (none = everything).
func restoreIncludes(t *Task) []string {
	if len(t.IncludedPaths) == 0 && t.RestoreOptions != nil {
		return t.RestoreOptions.Include
	}
	return t.IncludedPaths
}

// restoreArgsFor builds `restic restore` for one snapshot (or snapshot:subfolder)
// into target.
func restoreArgsFor(snapshot, target string, includes []string, o *RestoreOptions) []string {
	args := []string{"restore", "--json", "--target", target}
	if o != nil {
		for _, e := range o.Exclude {
			args = append(args, "--exclude", e)
		}
		if o.Overwrite != "" {
			args = append(args, "--overwrite", o.Overwrite)
		}
		if o.Verify {
			args = append(args, "--verify")
		}
		if o.Delete {
			args = append(args, "--delete")
		}
		if o.DryRun {
			args = append(args, "--dry-run")
		}
	}
	for _, inc := range includes {
		args = append(args, "--include", inc)
	}
	// `--` terminates option parsing so a snapshot id beginning with `-` cannot
	// be interpreted as a restic flag.
	args = append(args, "--", snapshot)
	return args
}

// checkArgs builds `restic check` arguments for the task's level (mirrors the
// server's checkArgs). The subset comes from the server as "part/parts".
func checkArgs(t *Task) []string {
	switch t.CheckLevel {
	case "full":
		return []string{"check", "--read-data"}
	case "rotating":
		if t.CheckSubset != "" {
			return []string{"check", "--read-data-subset=" + t.CheckSubset}
		}
	}
	return []string{"check"}
}

// statsArgs reads the repository's stored footprint (mirrors the server's
// stats()). raw-data mode also reports the snapshot count, so one command
// yields both figures.
func statsArgs() []string {
	return []string{"stats", "--json", "--no-lock", "--mode", "raw-data"}
}

// repoStatsFrom picks the figures out of `restic stats --json` output.
func repoStatsFrom(msg map[string]any) *RepoStats {
	num := func(key string) int64 {
		v, _ := msg[key].(float64)
		return int64(v)
	}
	return &RepoStats{SizeBytes: num("total_size"), SnapshotCount: num("snapshots_count")}
}

// jsonNum reads a numeric field of restic's JSON output; restic omits zero
// values, so an absent field reads as 0.
func jsonNum(msg map[string]any, key string) float64 {
	v, _ := msg[key].(float64)
	return v
}

// restoreProgress maps a `restic restore --json` status line to the progress
// fields a backup reports (mirrors the server's ResticService.restore).
// Skipped files count as done, or `--overwrite if-changed` never reaches 100 %.
func restoreProgress(msg map[string]any) map[string]any {
	return map[string]any{
		"percentDone": jsonNum(msg, "percent_done"),
		"bytesDone":   jsonNum(msg, "bytes_restored") + jsonNum(msg, "bytes_skipped"),
		"totalBytes":  jsonNum(msg, "total_bytes"),
		"filesDone":   jsonNum(msg, "files_restored") + jsonNum(msg, "files_skipped"),
		"totalFiles":  jsonNum(msg, "total_files"),
	}
}

// restoreSummaryToStats maps the restore summary to the final stats (mirrors
// the server): totals processed, and the progress fields at 100 %.
func restoreSummaryToStats(msg map[string]any) map[string]any {
	files := jsonNum(msg, "total_files")
	bytes := jsonNum(msg, "total_bytes")
	return map[string]any{
		"totalFilesProcessed": files,
		"totalBytesProcessed": bytes,
		"percentDone":         1,
		"bytesDone":           bytes,
		"totalBytes":          bytes,
		"filesDone":           files,
		"totalFiles":          files,
	}
}

// addRestoreStats sums the stats of the restores one task ran (one per drive
// on Windows); nil stands for none yet.
func addRestoreStats(total, next map[string]any) map[string]any {
	if next == nil {
		return total
	}
	if total == nil {
		return next
	}
	sum := map[string]any{"percentDone": 1}
	for _, k := range []string{"totalFilesProcessed", "totalBytesProcessed", "bytesDone", "totalBytes", "filesDone", "totalFiles"} {
		sum[k] = jsonNum(total, k) + jsonNum(next, k)
	}
	return sum
}

// isDamagedCheckOutput tells a check that found errors apart from one that
// could not run: restic ends the former with "Fatal: repository contains errors".
func isDamagedCheckOutput(output string) bool {
	return strings.Contains(strings.ToLower(output), "repository contains errors")
}

func hasRetention(ret *Retention) bool {
	if ret == nil {
		return false
	}
	return ret.KeepLast != nil || ret.KeepHourly != nil || ret.KeepDaily != nil ||
		ret.KeepWeekly != nil || ret.KeepMonthly != nil || ret.KeepYearly != nil ||
		ret.KeepWithin != "" || len(ret.KeepTags) > 0
}

func resticVersion(binary string) string {
	out, err := exec.Command(binary, "version").Output()
	if err != nil {
		return "unknown"
	}
	fields := strings.Fields(string(out))
	if len(fields) >= 2 {
		return fields[1]
	}
	return "unknown"
}
