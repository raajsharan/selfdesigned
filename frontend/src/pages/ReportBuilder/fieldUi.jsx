// Drop-down helpers shared by the option panel and the filter builder: a list of fields as options, with the type and a "not in every source" note.
export const fieldOpts = (fields) => fields.map((f) => ({ value: f.key, label: f.label, partial: f.partial, type: f.type }));

export const renderField = (o) => (
  <span className="rb-fopt">{o.label}<span className="rb-fopt-t">{o.data.type}</span>{o.data.partial ? <span className="rb-fopt-t">not in every source</span> : null}</span>
);

/** Props every field drop-down shares: searchable, full width, the option shows its type. */
export const FIELD_SELECT = { showSearch: true, optionFilterProp: 'label', optionRender: renderField, style: { width: '100%' } };
