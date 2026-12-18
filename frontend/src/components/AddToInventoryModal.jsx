import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, AutoComplete, Button, Form, Input, InputNumber, Modal, Select, Space, Spin, Tag } from 'antd';
import { Link } from 'react-router-dom';
import api, { errMsg } from '../api/client';
import { usePages } from '../context/PagesContext';
import { useAuth } from '../context/AuthContext';

/**
 * Push a discovered VM into a records page. Everything is filled in from the VM and its host: name, IP (discovered or from the MAC mapping), MAC,
 * OS and OS version, status, power state, host and host IP, CPU, memory, disk, and the department, location and assigned user of the host (its record, on the Virtual Env. Records page when it is there). The asset tag is the next free tag of the
 * department. Which of these the dialog shows, in which order, is set in Administration > Add-to-Inventory Fields. Each value goes into whichever field of the chosen page has the matching meaning or name; you can change anything before saving.
 */
export default function AddToInventoryModal({ type, vm, open, onClose, onDone }) {
  const { message } = App.useApp(); const [form] = Form.useForm(); const [dd, setDd] = useState({}); const [busy, setBusy] = useState(false); const [loading, setLoading] = useState(false);
  const [info, setInfo] = useState(null); const [loadErr, setLoadErr] = useState(null);
  const { canWrite } = useAuth(); const [addr, setAddr] = useState(''); const [savingAddr, setSavingAddr] = useState(false); const vmIdRef = useRef(null);
  const { pages } = usePages(); const targets = useMemo(() => pages.filter((p) => p.kind === 'records'), [pages]);
  const tagReq = useRef(0); const defReq = useRef(0); const submitting = useRef(false);
  // Department, location and assigned user come from the record of the VM's host (the "Virtual Env. Records" page when the host is on it).
  const hostPage = info?.host_record_page ? pages.find((p) => p.slug === info.host_record_page)?.title : null;
  const hostNote = hostPage ? `From its host's record on ${hostPage}` : 'Same as its host';
  useEffect(() => { api.get('/dropdowns').then((r) => setDd(r.data)).catch(() => {}); }, []);

  /** Next free asset tag of a department, on the chosen page (nothing when the page has no tag range for it). */
  const fillTag = useCallback(async (page, department) => {
    const mine = ++tagReq.current;
    if (!page || !department) return;
    try {
      const { data } = await api.get(`/p/${page}/tag-info`, { params: { department } });
      if (mine === tagReq.current && data.next) form.setFieldValue('asset_tag', data.next);
    } catch { /* the page has no tag range / no tag field: leave it empty */ }
  }, [form]);

  /** What the server knows about the VM and its host. A late answer of an earlier call (an old VM, a slow first try) is ignored. */
  const loadDefaults = useCallback(() => {
    const mine = ++defReq.current;
    setLoading(true); setLoadErr(null);
    api.get(`/${type}/vms/${vm.id}/inventory-defaults`).then((r) => {
      if (mine !== defReq.current) return;
      const d = r.data; setInfo(d);
      form.setFieldsValue({ vm_name: d.name, hostname: d.hostname, ip_address: d.ip_address || undefined, mac_address: d.mac_address || undefined, os_type: d.os_type || undefined, os_version: d.os_version || undefined,
        server_status: d.server_status, power_state: d.power_state || undefined, host_name: d.host_name || undefined, host_ip: d.host_ip || undefined, cpu_count: d.cpu_count || undefined, memory_gb: d.memory_gb || undefined,
        cluster: d.cluster || undefined, datacenter: d.datacenter || undefined, department: d.department || undefined, location: d.location || undefined,
        disk_gb: d.disk_gb ? Number(d.disk_gb) : undefined, assigned_user: d.assigned_user || undefined, vm_folder: d.vm_folder || undefined, discovery_server: d.discovery_server || undefined, vm_id: d.vm_id || undefined,
        generation: d.generation ?? undefined, memory_type: d.memory_type || undefined, uptime: d.uptime || undefined, snapshot_count: d.snapshot_count ?? undefined, oldest_snapshot: d.oldest_snapshot || undefined, guest_os: d.guest_os || undefined });
      fillTag(form.getFieldValue('page'), d.department);
    }).catch((e) => { if (mine !== defReq.current) return; const m = errMsg(e); setLoadErr(m); message.error(m); }).finally(() => { if (mine === defReq.current) setLoading(false); });
  }, [type, vm, form, message, fillTag]);

  /**
   * The host node's address, typed in (or taken back) when discovery could not read it: it is stored for the node, then the host's record is looked up again with it. Only the host's fields change;
   * what was edited in the dialog stays, and Department, Location and Assigned user are only replaced when the record was found.
   */
  const saveAddr = async (clear) => {
    const n = info?.host_node; const vmId = vm?.id; if (!n || savingAddr) return;
    const ip = clear ? '' : addr.trim();
    if (!clear && !ip) { message.warning("Enter the node's IPv4 address first"); return; }
    setSavingAddr(true);
    try {
      const { data: s } = await api.put(`/${type}/node-address`, { server_id: n.server_id, remote: n.remote, node: n.node, ip_address: ip });
      const { data: d } = await api.get(`/${type}/vms/${vmId}/inventory-defaults`);
      if (vmIdRef.current !== vmId) return;   // the dialog was closed or opened for another VM meanwhile
      setInfo(d); setAddr('');
      form.setFieldsValue(d.host_record_page
        ? { host_ip: d.host_ip || undefined, department: d.department || undefined, location: d.location || undefined, assigned_user: d.assigned_user || undefined }
        : { host_ip: d.host_ip || undefined });
      if (d.host_record_page) fillTag(form.getFieldValue('page'), d.department);
      if (clear) message.success('The typed-in address was removed');
      else if (d.host_record_page) message.success("The host's record was found");
      else message.warning(s.shared_with ? `Saved, but ${s.shared_with} other node(s) carry the same address, so it cannot identify a record` : 'Saved, but no record carries that address');
    } catch (e) { message.error(errMsg(e)); } finally { setSavingAddr(false); }
  };

  useEffect(() => {
    if (!open || !vm) return undefined;
    form.resetFields(); setInfo(null); setAddr(''); vmIdRef.current = vm.id;
    const page = (targets.find((p) => /^assets?[\s_-]*records?$/i.test(p.title) || /^assets?([_-]?records?)?$/i.test(p.slug)) || targets.find((p) => /asset/i.test(`${p.title} ${p.slug}`)) || targets[0])?.slug;   // Assets Records first
    // The row already knows the basics; the server adds the host, OS version, department and location.
    form.setFieldsValue({ page, vm_name: vm.name, hostname: vm.name, ip_address: vm.ip_address, mac_address: (vm.mac_addresses || [])[0], server_status: vm.is_off ? 'Inactive' : 'Active' });
    loadDefaults();
    return () => { defReq.current += 1; tagReq.current += 1; vmIdRef.current = null; };   // closing the dialog (or another VM) drops the answers (defaults, next free tag) that are still on their way
  }, [open, vm, form, targets, loadDefaults]);

  const opts = (k) => (dd[k] || []).map((v) => ({ value: v, label: v }));
  const osVersions = useMemo(() => { const t = form.getFieldValue('os_type'); const parents = dd.$parents?.os_version || {}; const all = dd.os_version || []; const mine = all.filter((v) => { const ps = [].concat(parents[v] || []); return !ps.length || !t || ps.some((p) => String(p).toLowerCase() === String(t).toLowerCase()); }); return (mine.length ? mine : all).map((v) => ({ value: v })); }, [dd, form, open, info]); // eslint-disable-line react-hooks/exhaustive-deps

  // One field of the dialog, as configured in Administration > Add-to-Inventory Fields.
  const control = (f) => {
    if (f.input === 'number') return <InputNumber min={0} style={{ width: '100%' }} />;
    if (f.input === 'combo') return <AutoComplete allowClear options={osVersions} filterOption={(i, o) => String(o.value).toLowerCase().includes(String(i).toLowerCase())} />;
    if (f.input === 'select') {
      const options = f.choices ? f.choices.map((v) => ({ value: v, label: v })) : opts(f.options);
      const onChange = f.key === 'os_type' ? () => form.setFieldValue('os_version', undefined) : f.key === 'department' ? (dep) => fillTag(form.getFieldValue('page'), dep) : undefined;
      return <Select allowClear showSearch options={options} onChange={onChange} />;
    }
    return <Input />;
  };
  const labelOf = (f) => (f.key === 'ip_address' ? <span>{f.label} {info?.ip_source === 'mac_mapping' && <Tag color="blue" style={{ marginLeft: 4 }}>from MAC mapping</Tag>}</span> : f.label);
  const extraOf = (f) => {
    if (f.key === 'disk_gb') return info && !info.disk_gb ? 'Not discovered yet: run discovery again' : undefined;
    if (['assigned_user', 'department', 'location'].includes(f.key)) return info?.[f.key] ? hostNote : undefined;
    if (f.key === 'asset_tag') return 'Next free tag of the department';
    return undefined;
  };

  const submit = async () => {
    if (submitting.current) return;   // a second click while the first one is still validating or saving must not send a second request
    submitting.current = true;
    try {
      let v; try { v = await form.validateFields(); } catch { return; }   // the form shows what is missing
      setBusy(true);
      try { await api.post(`/${type}/vms/${vm.id}/add-to-inventory`, v); message.success('Added'); onDone(); } catch (e) { message.error(errMsg(e)); } finally { setBusy(false); }
    } finally { submitting.current = false; }
  };
  // While the details of the VM could not be loaded the form has only "Add to page": saving it would create a nearly empty record, so "Try again" comes first.
  const row = { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 16px' };
  return (
    <Modal open={open} onCancel={onClose} onOk={submit} confirmLoading={busy} okButtonProps={{ disabled: !targets.length || loading || !!loadErr }} okText="Add record" title={`Add ${vm?.name || ''} to a page`} destroyOnClose width={720}>
      {!targets.length && <Alert type="warning" showIcon style={{ marginBottom: 12 }} message="There is no page to add it to yet" description={<>Create a records page in the <Link to="/admin/pages">Page Designer</Link> first.</>} />}
      {vm && !(vm.mac_addresses || []).length && <Alert type="warning" showIcon style={{ marginBottom: 12 }} message="No MAC address was discovered for this VM" description="If the chosen page requires one, enter it below." />}
      {loadErr && <Alert type="error" showIcon style={{ marginBottom: 12 }} message="The details of this VM could not be loaded" description={loadErr}
        action={<Button size="small" type="primary" onClick={loadDefaults} disabled={loading}>Try again</Button>} />}
      <Spin spinning={loading}>
        {info && !info.host_record_page && <Alert type="info" showIcon style={{ marginBottom: 12 }} message="The host's record was not found"
          description={<>No record of the host ({(info.host_tried && info.host_tried.length ? info.host_tried : [info.host_name]).filter(Boolean).join(' / ')}) was found on Virtual Env. Records, by name or IP address, so Department, Location and Assigned user are empty. Add the host there, or fill them in here.{info.host_note ? ` ${info.host_note}` : null}
            {info.host_node && canWrite && <div style={{ marginTop: 8 }}>
              <div style={{ marginBottom: 4 }}>Know the address of this node? Type it in and the record is looked up by it. It is kept for the node until you remove it.</div>
              <Space wrap>
                <Input style={{ width: 280 }} value={addr} onChange={(e) => setAddr(e.target.value)} onPressEnter={() => saveAddr(false)} disabled={savingAddr} placeholder="Node IPv4 address, e.g. 192.168.75.104" aria-label="IP address of the host node" />
                <Button type="primary" loading={savingAddr} onClick={() => saveAddr(false)}>Save and look up the record</Button>
                {info.host_ip_via === 'manual' && <Button disabled={savingAddr} onClick={() => saveAddr(true)}>Remove the typed-in address</Button>}
              </Space>
            </div>}</>} />}
        <Form form={form} layout="vertical" requiredMark="optional">
          <Form.Item name="page" label="Add to page" rules={[{ required: true, message: 'Choose a page' }]} extra="Only fields that carry a matching meaning or name on that page (name, IP, MAC, status, OS version, host IP, ...) are filled in.">
            <Select options={targets.map((p) => ({ value: p.slug, label: p.title }))} onChange={(page) => fillTag(page, form.getFieldValue('department'))} /></Form.Item>
          <div style={row}>
            {(info?.fields || []).map((f) => (
              <Form.Item key={f.key} name={f.key} label={labelOf(f)} extra={extraOf(f)} rules={f.required ? [{ required: true, message: `${f.label} is required` }] : undefined}>{control(f)}</Form.Item>
            ))}
          </div>
        </Form>
      </Spin>
    </Modal>
  );
}
