import { BadRequestException, ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { chain, ChainBuilder, createDbMock } from '../testing/db-mock';
import { ProxmoxService } from './proxmox.service';
import { AccessControlService } from '../common/access-control.service';
import { ResticService } from '../restic/restic.service';
import { TargetsService } from '../targets/targets.service';
import { JobsService } from '../jobs/jobs.service';
import { RunRetryService } from '../jobs/run-retry.service';
import { PruneRunnerService } from '../jobs/prune-runner.service';
import { RepositoriesService } from '../repositories/repositories.service';
import type { ProxmoxAgentInfo } from './proxmox.contract';
import { announcesCluster } from './cluster-identity';
import { MergeProxmoxClusterDto, ProxmoxAgentInfoDto } from './dto/proxmox.dto';

// The CA file before and after PVE re-issued it with the same key.
const OLD_FILE = 'ab'.repeat(32);
const NEW_FILE = 'cd'.repeat(32);
const KEY = 'ef'.repeat(32);

const base = {
  id: 'cluster-1',
  name: 'Edge',
  slug: 'edge',
  pve_cluster_id: OLD_FILE,
  pve_ca_key_id: null as string | null,
  cluster_name: 'edge',
  primary_agent_id: 'agent-1',
  inventory: null,
  inventory_at: null,
  inventory_error: null,
  inventory_requested_at: null,
  owner_id: null,
};

const info = (clusterId: string, caKeyId?: string): ProxmoxAgentInfo => ({
  clusterId,
  caKeyId,
  clusterName: 'edge',
  node: 'pve1',
  pveVersion: 'pve-manager/9.3.1',
});

function byTable(map: Record<string, ChainBuilder>) {
  return (table: string) => map[table.split(' ')[0]] ?? chain();
}

function make(opts: {
  select?: Record<string, ChainBuilder>;
  update?: Record<string, ChainBuilder>;
  insert?: Record<string, ChainBuilder>;
  del?: Record<string, ChainBuilder>;
}) {
  const mock = createDbMock({
    selectFrom: byTable(opts.select ?? {}),
    updateTable: byTable(opts.update ?? {}),
    insertInto: byTable(opts.insert ?? {}),
    deleteFrom: byTable(opts.del ?? {}),
  });
  (mock.db as unknown as { transaction: unknown }).transaction = () => ({
    execute: (cb: (trx: unknown) => Promise<unknown>) => cb(mock.db),
  });
  const service = new ProxmoxService(
    mock.db,
    {} as AccessControlService,
    {} as ResticService,
    {} as TargetsService,
    {} as JobsService,
    {} as RunRetryService,
    {} as PruneRunnerService,
    {} as RepositoriesService,
  );
  const clusterOf = (i: ProxmoxAgentInfo) =>
    (service as unknown as { clusterOf(i: ProxmoxAgentInfo): Promise<unknown> }).clusterOf(i);
  return { service, mock, clusterOf };
}

describe('announcesCluster', () => {
  it('matches by CA file or, when both know it, by CA key', () => {
    expect(announcesCluster(info(OLD_FILE), base)).toBe(true);
    expect(announcesCluster(info(NEW_FILE), base)).toBe(false);
    expect(announcesCluster(info(NEW_FILE, KEY), { ...base, pve_ca_key_id: KEY })).toBe(true);
    expect(announcesCluster(info(NEW_FILE, KEY), base)).toBe(false);
    expect(announcesCluster(info(NEW_FILE), { ...base, pve_ca_key_id: KEY })).toBe(false);
  });
});

describe('ProxmoxService — cluster identity across a CA re-issue', () => {
  it('finds the cluster by its CA key and follows the re-issued CA file', async () => {
    const select = chain({ executeTakeFirst: { ...base, pve_ca_key_id: KEY } });
    const update = chain({
      executeTakeFirst: {
        ...base,
        pve_ca_key_id: KEY,
        pve_cluster_id: NEW_FILE,
      },
    });
    const { clusterOf, mock } = make({
      select: { proxmox_clusters: select },
      update: { proxmox_clusters: update },
    });

    const found = (await clusterOf(info(NEW_FILE, KEY))) as typeof base;

    expect(select.where).toHaveBeenCalledWith('pve_ca_key_id', '=', KEY);
    expect(update.set).toHaveBeenCalledWith(expect.objectContaining({ pve_cluster_id: NEW_FILE }));
    expect(found).toMatchObject({
      id: 'cluster-1',
      slug: 'edge',
      pve_cluster_id: NEW_FILE,
    });
    expect(mock.insertInto).not.toHaveBeenCalled();
  });

  it('leaves an unchanged cluster alone', async () => {
    const { clusterOf, mock } = make({
      select: {
        proxmox_clusters: chain({
          executeTakeFirst: { ...base, pve_ca_key_id: KEY },
        }),
      },
    });
    await clusterOf(info(OLD_FILE, KEY));
    expect(mock.updateTable).not.toHaveBeenCalled();
  });

  it('learns the CA key of a cluster registered by an older agent', async () => {
    const select = chain();
    select.executeTakeFirst
      .mockResolvedValueOnce(undefined) // by key
      .mockResolvedValueOnce(base); // by file
    const update = chain({ executeTakeFirst: { ...base, pve_ca_key_id: KEY } });
    const { clusterOf } = make({
      select: { proxmox_clusters: select },
      update: { proxmox_clusters: update },
    });

    expect(await clusterOf(info(OLD_FILE, KEY))).toMatchObject({
      pve_ca_key_id: KEY,
    });
    expect(update.set).toHaveBeenCalledWith({ pve_ca_key_id: KEY });
    expect(update.where).toHaveBeenCalledWith('pve_ca_key_id', 'is', null);
  });

  it('keeps the cluster when another row holds the re-issued CA already', async () => {
    const row = { ...base, pve_ca_key_id: KEY };
    const update = chain();
    update.executeTakeFirst.mockRejectedValue(
      Object.assign(new Error('duplicate key'), { code: '23505' }),
    );
    const { clusterOf } = make({
      select: { proxmox_clusters: chain({ executeTakeFirst: row }) },
      update: { proxmox_clusters: update },
    });
    expect(await clusterOf(info(NEW_FILE, KEY))).toBe(row);
  });

  it('stores the CA key of a new cluster', async () => {
    const insert = chain({ executeTakeFirst: { ...base, pve_ca_key_id: KEY } });
    const { service } = make({
      select: { proxmox_clusters: chain({ executeTakeFirst: undefined }) },
      insert: { proxmox_clusters: insert },
    });
    await service.registerCluster('agent-1', info(OLD_FILE, KEY));
    expect(insert.values).toHaveBeenCalledWith(
      expect.objectContaining({ pve_cluster_id: OLD_FILE, pve_ca_key_id: KEY }),
    );
  });
});

describe('ProxmoxService — merging a duplicate registration', () => {
  const orphan = { ...base };
  const duplicate = {
    ...base,
    id: 'cluster-2',
    name: 'Edge',
    slug: 'edge-2',
    pve_cluster_id: NEW_FILE,
    pve_ca_key_id: KEY,
    primary_agent_id: 'agent-2',
  };

  function merge(opts: { agents?: unknown[]; dupJob?: { name: string } }) {
    const clusters = chain();
    clusters.executeTakeFirst.mockResolvedValueOnce(orphan).mockResolvedValueOnce(duplicate);
    const jobs = chain({ executeTakeFirst: opts.dupJob });
    const clusterUpdate = chain();
    const jobUpdate = chain();
    const del = chain();
    const made = make({
      select: {
        proxmox_clusters: clusters,
        agents: chain({ execute: opts.agents ?? [] }),
        backup_jobs: jobs,
      },
      update: { proxmox_clusters: clusterUpdate, backup_jobs: jobUpdate },
      del: { proxmox_clusters: del },
    });
    jest.spyOn(made.service, 'get').mockResolvedValue({} as never);
    return { ...made, clusterUpdate, jobUpdate, del };
  }

  it('keeps the slug and jobs, takes over the identity and agents, deletes the duplicate', async () => {
    const { service, clusterUpdate, jobUpdate, del } = merge({});

    await service.merge('cluster-1', 'cluster-2');

    expect(del.where).toHaveBeenCalledWith('id', '=', 'cluster-2');
    const patch = clusterUpdate.set.mock.calls[0][0];
    expect(patch).toMatchObject({
      pve_cluster_id: NEW_FILE,
      pve_ca_key_id: KEY,
      primary_agent_id: 'agent-2',
      inventory_requested_at: expect.any(Date),
    });
    expect(patch).not.toHaveProperty('slug');
    expect(patch).not.toHaveProperty('name');
    expect(clusterUpdate.where).toHaveBeenCalledWith('id', '=', 'cluster-1');
    expect(jobUpdate.set).toHaveBeenCalledWith(expect.objectContaining({ agent_id: 'agent-2' }));
    expect(jobUpdate.where).toHaveBeenCalledWith('proxmox_cluster_id', '=', 'cluster-1');
  });

  it('refuses while an agent still announces the cluster that would be kept', async () => {
    const { service, mock } = merge({
      agents: [{ id: 'agent-1', name: 'pve1', proxmox_info: info(OLD_FILE) }],
    });
    await expect(service.merge('cluster-1', 'cluster-2')).rejects.toBeInstanceOf(ConflictException);
    expect(mock.deleteFrom).not.toHaveBeenCalled();
  });

  it('refuses when the duplicate is backed up by a job (its snapshots carry its slug)', async () => {
    const { service, mock } = merge({ dupJob: { name: 'Cluster nightly' } });
    await expect(service.merge('cluster-1', 'cluster-2')).rejects.toThrow(/Cluster nightly/);
    expect(mock.deleteFrom).not.toHaveBeenCalled();
  });

  it('refuses to merge a cluster into itself', async () => {
    const { service } = merge({});
    await expect(service.merge('cluster-1', 'cluster-1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('Proxmox identity DTOs', () => {
  const announce = {
    clusterId: OLD_FILE,
    clusterName: 'edge',
    node: 'pve1',
    pveVersion: '9.3.1',
  };

  it('accepts an announcement with or without a CA key', async () => {
    expect(
      await validate(plainToInstance(ProxmoxAgentInfoDto, announce), {
        forbidNonWhitelisted: true,
        whitelist: true,
      }),
    ).toEqual([]);
    expect(
      await validate(plainToInstance(ProxmoxAgentInfoDto, { ...announce, caKeyId: KEY }), {
        forbidNonWhitelisted: true,
        whitelist: true,
      }),
    ).toEqual([]);
    const bad = await validate(
      plainToInstance(ProxmoxAgentInfoDto, { ...announce, caKeyId: 'nope' }),
    );
    expect(bad.map((e) => e.property)).toEqual(['caKeyId']);
  });

  it('needs the duplicate to merge', async () => {
    expect(
      await validate(plainToInstance(MergeProxmoxClusterDto, { duplicate: 'edge-2' })),
    ).toEqual([]);
    expect(
      (await validate(plainToInstance(MergeProxmoxClusterDto, {}))).map((e) => e.property),
    ).toEqual(['duplicate']);
  });
});
