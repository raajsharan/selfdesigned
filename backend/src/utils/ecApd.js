// Endpoint Central Automated Patch Deployment (APD) tasks, tied to the computers' static groups.
// EC lists APD tasks (api/1.3/patch/apdTaskListdetails) but its reference does not say which computers a task targets. The only link used here
// is the name: a task belongs to a group when the group's name is the task's own name or is named in one of the task's target fields.
const norm = (v) => String(v === undefined || v === null ? '' : v).replace(/\s+/g, ' ').trim().toLowerCase();

// Fields EC builds use for "what this task is aimed at". Each may hold a string, a list of strings or a list of { name } objects.
const TARGET_FIELDS = ['target_name', 'target_names', 'targets', 'target', 'target_list', 'target_group', 'target_groups', 'group_name', 'group_names',
  'custom_group', 'custom_groups', 'customgroup_name', 'customgroup_names', 'cg_name', 'cg_names'];

const namesOf = (v) => {
  if (v === undefined || v === null) return [];
  if (Array.isArray(v)) return v.flatMap(namesOf);
  if (typeof v === 'object') return namesOf(v.name ?? v.group_name ?? v.target_name ?? v.cg_name);
  return String(v).split(/[,;]/).map(norm).filter((s) => s && s !== '--');
};

/** { id, name, status, targets[] } for one raw APD task from EC; null when it has no name. */
function mapTask(a) {
  const pick = (keys) => { for (const k of keys) { const v = a[k]; if (v !== undefined && v !== null && String(v).trim() !== '' && String(v).trim() !== '--') return v; } return null; };
  const name = pick(['task_name', 'taskName', 'name', 'apd_task_name']);
  if (name === null) return null;
  const id = pick(['task_id', 'taskId', 'id']);
  const status = pick(['collection_status', 'task_status', 'status']);
  return { id: id === null ? null : String(id), name: String(name).trim(), status: status === null ? null : String(status),
    targets: [...new Set(TARGET_FIELDS.flatMap((k) => namesOf(a[k])))] };
}

/** Which tasks belong to which group name: Map(lower-case group name -> [{ id, name, status }]). */
function indexTasks(tasks) {
  const byGroup = new Map();
  const add = (key, t) => { if (!key) return; if (!byGroup.has(key)) byGroup.set(key, new Map()); byGroup.get(key).set(t.id ?? t.name, { id: t.id, name: t.name, status: t.status }); };
  for (const t of tasks) { add(norm(t.name), t); for (const g of t.targets) add(g, t); }
  return byGroup;
}

/** The APD tasks that apply to a computer that is in these groups ([{ id, name }]). Each task is listed once, in task-name order. */
function jobsFor(index, groups) {
  const found = new Map();
  for (const g of groups) for (const [k, t] of index.get(norm(g.name)) || []) found.set(k, t);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = { mapTask, indexTasks, jobsFor, norm };
