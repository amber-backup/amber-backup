import { sql } from 'kysely';
import type { ProxmoxAgentInfo } from './proxmox.contract';

/**
 * How Amber recognizes a PVE cluster: the hash of its root CA file
 * (`pve_cluster_id`) and the hash of the CA's public key (`pve_ca_key_id`).
 * PVE may re-issue the CA with the same key, which changes only the former.
 */
export interface PveClusterIdentity {
  pve_cluster_id: string;
  pve_ca_key_id: string | null;
}

/** Whether a node agent's announcement belongs to the cluster. */
export function announcesCluster(info: ProxmoxAgentInfo, cluster: PveClusterIdentity): boolean {
  if (info.clusterId === cluster.pve_cluster_id) return true;
  return !!info.caKeyId && info.caKeyId === cluster.pve_ca_key_id;
}

/** SQL condition on `agents.proxmox_info`, the same as `announcesCluster`. */
export function announcesClusterSql(cluster: PveClusterIdentity) {
  if (!cluster.pve_ca_key_id) {
    return sql<boolean>`proxmox_info->>'clusterId' = ${cluster.pve_cluster_id}`;
  }
  return sql<boolean>`(proxmox_info->>'clusterId' = ${cluster.pve_cluster_id} OR proxmox_info->>'caKeyId' = ${cluster.pve_ca_key_id})`;
}

/** A Postgres unique violation (e.g. two rows claiming the same CA). */
export function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === '23505';
}
