-- Migration & Discovery > Windows Hypervisor (Hyper-V). A host is reached over SSH (Windows OpenSSH Server) with a username + password
-- and asked for its VMs with PowerShell (the Hyper-V module).
CREATE TABLE IF NOT EXISTS hyperv_servers (
  id                 SERIAL PRIMARY KEY,
  name               VARCHAR(128) NOT NULL UNIQUE,
  host               VARCHAR(255) NOT NULL,
  username           VARCHAR(255) NOT NULL,
  password_encrypted TEXT NOT NULL,
  enabled            BOOLEAN NOT NULL DEFAULT TRUE,
  last_discovery_at  TIMESTAMPTZ,
  last_error         TEXT,
  record_id          BIGINT,                 -- the "Virtual Env. Records" record this server was registered from
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS hyperv_vms (
  id             BIGSERIAL PRIMARY KEY,
  server_id      INT NOT NULL REFERENCES hyperv_servers(id) ON DELETE CASCADE,
  vm_guid        VARCHAR(64) NOT NULL,
  name           VARCHAR(255) NOT NULL,
  state          VARCHAR(32),               -- Running, Off, Paused, Saved ...
  ip_address     VARCHAR(64),
  ip_source      VARCHAR(16),               -- 'mac_mapping' when filled from the uploaded MAC mapping files
  mac_addresses  TEXT[] NOT NULL DEFAULT '{}',
  guest_os       VARCHAR(255),
  guest_hostname VARCHAR(255),
  cpu_count      INT,
  memory_mb      INT,
  disk_gb        NUMERIC(10,1),
  generation     INT,
  snapshot_count INT NOT NULL DEFAULT 0,
  first_seen     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (server_id, vm_guid)
);
CREATE INDEX IF NOT EXISTS idx_hyperv_vms_name ON hyperv_vms (lower(name));

CREATE TABLE IF NOT EXISTS hyperv_snapshots (
  id          BIGSERIAL PRIMARY KEY,
  vm_id       BIGINT NOT NULL REFERENCES hyperv_vms(id) ON DELETE CASCADE,
  name        VARCHAR(255) NOT NULL,
  description TEXT,
  created_at  TIMESTAMPTZ
);

-- Hosts whose PowerShell is older than 5.1 are read by a playbook that does not use the Ansible Windows modules (set by hand, or by the first run that needed it).
ALTER TABLE hyperv_servers ADD COLUMN IF NOT EXISTS compat_mode BOOLEAN NOT NULL DEFAULT FALSE;

-- The inventory record this server was registered from, remembered while the record is not a Hyper-V host (its OS Type changed, it was deleted or decommissioned): the server is switched off and
-- detached (record_id empty) meanwhile, and switched on again when the record comes back.
ALTER TABLE hyperv_servers ADD COLUMN IF NOT EXISTS detached_record_id BIGINT;

-- What the host reports about itself, read with the VMs (shown on the Topology tab): hardware model, uptime, CPU load, memory and local disks.
CREATE TABLE IF NOT EXISTS hyperv_host_info (
  server_id     INT PRIMARY KEY REFERENCES hyperv_servers(id) ON DELETE CASCADE,
  host_name     VARCHAR(255),
  manufacturer  VARCHAR(128),
  model         VARCHAR(128),
  cpu_pct       NUMERIC(5,1),
  mem_mb_total  BIGINT,
  mem_mb_used   BIGINT,
  disk_gb_total NUMERIC(12,1),
  disk_gb_used  NUMERIC(12,1),
  uptime_s      BIGINT,
  collected_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- How the host was reached at the last discovery ("SSH", "WinRM (HTTPS 5986)" ...), shown as the port on the Topology tab.
ALTER TABLE hyperv_servers ADD COLUMN IF NOT EXISTS last_via VARCHAR(64);

-- Details the collection script reads of each VM that the Add-to-Inventory dialog can offer as additional fields (Administration > Add-to-Inventory Fields).
ALTER TABLE hyperv_vms ADD COLUMN IF NOT EXISTS memory_type VARCHAR(16);   -- Dynamic / Static
ALTER TABLE hyperv_vms ADD COLUMN IF NOT EXISTS uptime_s BIGINT;           -- seconds the VM had been running when it was read (0 when it was off)

-- How a server is read: 'ansible' (Ansible over SSH or WinRM, the default) or 'pwsh' (PowerShell on this server, Invoke-Command over WinRM; needs pwsh installed, see the README).
ALTER TABLE hyperv_servers ADD COLUMN IF NOT EXISTS collect_via VARCHAR(16) NOT NULL DEFAULT 'ansible' CHECK (collect_via IN ('ansible', 'pwsh'));
