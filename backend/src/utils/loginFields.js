// Which fields of a records page hold the login (user name and password) used to reach the host itself over SSH / WinRM.
// Shared by everything that logs in with the login saved on a record: the ME and Nessus agent install / verify, renaming a host, and
// adding a record to Migration & Discovery. Pages are designed by administrators, so the fields are named in many ways
// ("SSH Password", "Asset Password", "OS login"): the names an administrator listed in a setting win, otherwise they are found by their key / label.
const names = (s) => String(s || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

/** The first field whose key or label is one of the listed names (and which is, or is not, a password field as asked). */
const findField = (fields, wanted, password) => names(wanted)
  .map((n) => fields.find((f) => (f.type === 'password') === password && (String(f.key).toLowerCase() === n || String(f.label || '').toLowerCase() === n))).find(Boolean);

// Logins of something other than the operating system of the host, kept on the same page (the management controller, a database, vCenter ...):
// never guessed as the host login. An administrator can still name such a field in the setting.
const NOT_THE_OS = /idrac|\bdrac\b|\bilo\b|\bbmc\b|ipmi|vcenter|vsphere|esxi|snmp|database|\bdb\b|\bsql\b|ldap/i;
// Text fields that name a person, a date or a note rather than a login ("Assigned User", "Requested by", "Additional Remarks").
const NOT_A_LOGIN = /assign|owner|request|creat|modif|updat|depart|contact|e-?mail|remark|note|comment/i;

/**
 * The login fields of a page: { user, password } (each a field or null). `cfg` may carry login_user_fields / login_pass_fields:
 * comma-separated keys or labels, tried in order; when none of them is on the page the fields are found by what they are called,
 * and a single remaining password field is taken as the password.
 */
function loginFields(fields, cfg) {
  const c = cfg || {};
  const hay = (f) => `${f.key} ${f.label || ''}`.toLowerCase();
  const pw = fields.filter((f) => f.type === 'password' && !NOT_THE_OS.test(hay(f)));
  const txt = fields.filter((f) => (f.type === 'text' || f.type === undefined) && !NOT_THE_OS.test(hay(f)) && !NOT_A_LOGIN.test(hay(f)));
  const pick = (list, ...res) => { for (const re of res) { const hit = list.find((f) => re.test(hay(f))); if (hit) return hit; } return null; };
  const password = findField(fields, c.login_pass_fields, true)
    || pick(pw, /ssh/, /login|logon/, /os |os_|admin|root|server/, /asset|host|machine|guest|vm/, /pass/) || (pw.length === 1 ? pw[0] : null);
  const user = findField(fields, c.login_user_fields, false)
    || pick(txt, /ssh.*user|user.*ssh/, /login.*(user|name|id)|user.*(name|id)/, /user|username|login|account/, /admin|root/);
  return { user, password };
}

module.exports = { loginFields, findField, names };
