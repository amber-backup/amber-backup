import { Kysely, sql } from 'kysely';

/**
 * `proxmox_clusters.pve_ca_key_id`: sha256 of the public key of the cluster's
 * root CA, as node agents announce it (`ProxmoxAgentInfo.caKeyId`). PVE may
 * re-issue `/etc/pve/pve-root-ca.pem` with the same key (a new validity, e.g.
 * on an upgrade); the file's hash (`pve_cluster_id`) changes then and used to
 * register the cluster a second time. The key id stays: a cluster is found by
 * it first and `pve_cluster_id` follows the new file. Null until an agent
 * announcing it polls (older agents send only `clusterId`).
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE proxmox_clusters ADD COLUMN pve_ca_key_id text UNIQUE`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE proxmox_clusters DROP COLUMN pve_ca_key_id`.execute(db);
}
