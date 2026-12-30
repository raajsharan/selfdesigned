CREATE TABLE IF NOT EXISTS proxmox_servers (
  id                    SERIAL PRIMARY KEY,
  name                  VARCHAR(128) NOT NULL UNIQUE,
  host                  VARCHAR(255) NOT NULL,
  port                  INT NOT NULL DEFAULT 8006,
  token_id              VARCHAR(255) NOT NULL,         -- user@realm!tokenname
  token_secret_encrypted TEXT NOT NULL,
  verify_ssl            BOOLEAN NOT NULL DEFAULT TRUE,
  enabled               BOOLEAN NOT NULL DEFAULT TRUE,
  last_discovery_at     TIMESTAMPTZ,
  last_error            TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS proxmox_vms (
  id             BIGSERIAL PRIMARY KEY,
  server_id      INT NOT NULL REFERENCES proxmox_servers(id) ON DELETE CASCADE,
  vmid           INT NOT NULL,
  type           VARCHAR(8) NOT NULL DEFAULT 'qemu',   -- qemu | lxc
  name           VARCHAR(255),
  node           VARCHAR(128),
  status         VARCHAR(32),
  ip_address     VARCHAR(64),
  mac_addresses  TEXT[] NOT NULL DEFAULT '{}',
  os_type        VARCHAR(64),
  cpu_count      INT,
  memory_mb      INT,
  disk_gb        NUMERIC(10,1),
  tags           TEXT,
  is_template    BOOLEAN NOT NULL DEFAULT FALSE,
  snapshot_count INT NOT NULL DEFAULT 0,
  first_seen     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (server_id, vmid, type)
);

CREATE TABLE IF NOT EXISTS proxmox_snapshots (
  id          BIGSERIAL PRIMARY KEY,
  vm_id       BIGINT NOT NULL REFERENCES proxmox_vms(id) ON DELETE CASCADE,
  name        VARCHAR(255) NOT NULL,
  description TEXT,
  created_at  TIMESTAMPTZ
);

-- 'mac_mapping' when the IP was filled from the uploaded MAC mapping files instead of being discovered.
ALTER TABLE proxmox_vms ADD COLUMN IF NOT EXISTS ip_source VARCHAR(16);

-- Server registered automatically from an inventory record whose OS Type is Proxmox.
ALTER TABLE proxmox_servers ADD COLUMN IF NOT EXISTS record_id BIGINT;

-- Sign in with username + realm + password (like the other tools). The API token is optional and, when filled in, is used instead.
ALTER TABLE proxmox_servers ADD COLUMN IF NOT EXISTS username VARCHAR(128);
ALTER TABLE proxmox_servers ADD COLUMN IF NOT EXISTS realm VARCHAR(32) NOT NULL DEFAULT 'pam';
ALTER TABLE proxmox_servers ADD COLUMN IF NOT EXISTS password_encrypted TEXT;
ALTER TABLE proxmox_servers ALTER COLUMN token_id DROP NOT NULL;
ALTER TABLE proxmox_servers ALTER COLUMN token_secret_encrypted DROP NOT NULL;

-- Host name of the guest (LXC config / QEMU guest agent), shown on the MAC lookup tab.
ALTER TABLE proxmox_vms ADD COLUMN IF NOT EXISTS guest_hostname VARCHAR(255);

-- The operating system the QEMU guest agent reported (agent/get-osinfo: "Windows Server 2019 Standard", "Ubuntu 22.04.3 LTS"). os_type stays Proxmox's own OS Type setting (win11, l26 ...);
-- the pages show this one when there is one, else the setting in words. A stopped guest keeps what it said while it ran.
ALTER TABLE proxmox_vms ADD COLUMN IF NOT EXISTS guest_os VARCHAR(255);

-- The inventory record this server was registered from, remembered while the record is not a Proxmox host (its OS Type changed, it was deleted or decommissioned): the server is switched off and
-- detached (record_id empty) meanwhile, and switched on again when the record comes back.
ALTER TABLE proxmox_servers ADD COLUMN IF NOT EXISTS detached_record_id BIGINT;

-- Seconds since the guest started (a running guest only) and its resource pool, for the VM list.
ALTER TABLE proxmox_vms ADD COLUMN IF NOT EXISTS uptime_s BIGINT;
ALTER TABLE proxmox_vms ADD COLUMN IF NOT EXISTS pool VARCHAR(128);

-- A Proxmox Datacenter Manager lists the guests of several remotes (clusters) in one server: their VM IDs may repeat, so the remote is part of the key ('' for a Proxmox VE server).
ALTER TABLE proxmox_vms ADD COLUMN IF NOT EXISTS remote VARCHAR(128) NOT NULL DEFAULT '';
ALTER TABLE proxmox_vms DROP CONSTRAINT IF EXISTS proxmox_vms_server_id_vmid_type_key;
CREATE UNIQUE INDEX IF NOT EXISTS proxmox_vms_key ON proxmox_vms (server_id, remote, vmid, type);

-- One row per Proxmox node (of a Datacenter Manager: per remote and node), read at discovery time for the Topology tab. A node without VMs appears here and nowhere else.
-- CPU in cores (used = load * cores), memory in MB, storage per storage ({ id, shared, total, used } in bytes); remote is '' for a plain Proxmox VE server.
CREATE TABLE IF NOT EXISTS proxmox_nodes (
  server_id     INT NOT NULL REFERENCES proxmox_servers(id) ON DELETE CASCADE,
  remote        VARCHAR(128) NOT NULL DEFAULT '',
  node          VARCHAR(128) NOT NULL,
  status        VARCHAR(32),
  cpu_model     VARCHAR(255),
  cpu_cores     NUMERIC(8,2),
  cpu_used      NUMERIC(10,3),
  mem_mb_total  BIGINT,
  mem_mb_used   BIGINT,
  storages      JSONB NOT NULL DEFAULT '[]',
  uptime_s      BIGINT,
  collected_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (server_id, remote, node)
);

-- The node's IPv4 address, read at discovery time so the Filled tab can show the "Host IP Address" of a VM whose host has no inventory record. ip_from says where it came from:
-- 'node network' (the node's management interface), 'cluster status', 'remote config' (Datacenter Manager: the address the remote was added with) or 'server address' (the only node, reached by IP).
-- Best effort: empty when nothing could be read; the last known address is kept (for 14 days since ip_at, and only while nothing as good is read) when a later discovery cannot read it. A database that already has proxmox_nodes gets the columns here.
-- ip_at is when the address was last read from the node (a kept address keeps its old time, so it can expire).
ALTER TABLE proxmox_nodes ADD COLUMN IF NOT EXISTS ip_address VARCHAR(64);
ALTER TABLE proxmox_nodes ADD COLUMN IF NOT EXISTS ip_from VARCHAR(32);
ALTER TABLE proxmox_nodes ADD COLUMN IF NOT EXISTS ip_at TIMESTAMPTZ;

-- Why the address of a node could not be read at the last discovery (HTTP statuses only), shown in the Add dialog. ip_from 'manual' is an address a user typed in there: above every discovered one, never replaced or let go.
ALTER TABLE proxmox_nodes ADD COLUMN IF NOT EXISTS ip_note VARCHAR(255);
