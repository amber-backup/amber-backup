package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"math/big"
	"testing"
	"time"
)

func testCAPem(t *testing.T, key *ecdsa.PrivateKey, notBefore time.Time) []byte {
	t.Helper()
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(notBefore.Unix()),
		Subject: pkix.Name{
			CommonName:         "Proxmox Virtual Environment",
			OrganizationalUnit: []string{"11111111-2222-3333-4444-555555555555"},
			Organization:       []string{"PVE Cluster Manager CA"},
		},
		NotBefore:             notBefore,
		NotAfter:              notBefore.AddDate(10, 0, 0),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func TestCAKeyIDSurvivesReissue(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	old := testCAPem(t, key, time.Date(2016, 1, 1, 0, 0, 0, 0, time.UTC))
	reissued := testCAPem(t, key, time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC))
	if sha256.Sum256(old) == sha256.Sum256(reissued) {
		t.Fatal("test setup: both files hash the same")
	}
	a, b := caKeyID(old), caKeyID(reissued)
	if a == "" || a != b {
		t.Fatalf("key id changed on re-issue: %q → %q", a, b)
	}

	other, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if caKeyID(testCAPem(t, other, time.Now())) == a {
		t.Fatal("another key gave the same id")
	}
}

func TestCAKeyIDSkipsOtherBlocksAndRejectsGarbage(t *testing.T) {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	ca := testCAPem(t, key, time.Now())
	junk := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: []byte("x")})
	if got := caKeyID(append(junk, ca...)); got != caKeyID(ca) || got == "" {
		t.Fatalf("leading non-certificate block: got %q", got)
	}
	for _, in := range [][]byte{nil, []byte("not pem"), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte("x")})} {
		if got := caKeyID(in); got != "" {
			t.Fatalf("caKeyID(%q) = %q, want empty", in, got)
		}
	}
}

func TestProxmoxDisabled(t *testing.T) {
	for v, want := range map[string]bool{"": false, "on": false, "off": true, "OFF": true, "0": true, "false": true, "no": true} {
		t.Setenv("AMBER_PROXMOX", v)
		if got := proxmoxDisabled(); got != want {
			t.Errorf("AMBER_PROXMOX=%q: disabled=%v, want %v", v, got, want)
		}
	}
}

func TestNewProxmoxRuntimeOptOut(t *testing.T) {
	t.Setenv("AMBER_PROXMOX_MOCK", t.TempDir())
	t.Setenv("AMBER_PROXMOX", "off")
	if rt := newProxmoxRuntime(); rt != nil {
		t.Fatal("runtime created despite AMBER_PROXMOX=off")
	}
}

// flakyInfoBackend fails Info until ok is set (a node whose /etc/pve is not
// mounted yet).
type flakyInfoBackend struct {
	pveBackend
	ok    bool
	calls int
}

func (b *flakyInfoBackend) Name() string { return "flaky" }

func (b *flakyInfoBackend) Info(context.Context) (*ProxmoxAgentInfo, error) {
	b.calls++
	if !b.ok {
		return nil, errors.New("open /etc/pve/pve-root-ca.pem: no such file or directory")
	}
	return &ProxmoxAgentInfo{ClusterID: "c", Node: "n"}, nil
}

func TestAgentInfoRetriesUntilTheNodeIsReadable(t *testing.T) {
	be := &flakyInfoBackend{}
	rt := &pveRuntime{backend: be, busy: map[int]bool{}}
	ctx := context.Background()

	if _, err := rt.agentInfo(ctx); err == nil || rt.ready() {
		t.Fatal("unreadable node reported as ready")
	}
	// Within the retry window the backend is not asked again.
	if _, err := rt.agentInfo(ctx); err == nil || be.calls != 1 {
		t.Fatalf("retried too early: %d calls", be.calls)
	}

	be.ok = true
	rt.failedAt = time.Now().Add(-pveInfoRetry - time.Second)
	info, err := rt.agentInfo(ctx)
	if err != nil || info == nil || !rt.ready() {
		t.Fatalf("not ready after the node became readable: %v", err)
	}

	// A later failure keeps the known info.
	be.ok = false
	rt.infoAt = time.Now().Add(-pveInfoTTL - time.Second)
	if info, err := rt.agentInfo(ctx); err != nil || info == nil {
		t.Fatalf("lost the known info on a failed refresh: %v", err)
	}
}
