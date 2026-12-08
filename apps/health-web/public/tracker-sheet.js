// The sheet owns the draft. The journal owns validation, persistence and derived values.
export function editRow(tr, fields, commit, cancel) {
  const active=tr.closest('tbody').querySelector('tr[data-editing]');
  if(active){
    active.querySelector('[role=alert]').textContent='Save or cancel this row before editing another.';
    active.querySelector('button').focus();
    return false;
  }
  tr.dataset.editing='true';
  const controls = [];
  for (const field of fields) {
    const input = document.createElement(field.options ? 'select' : field.multiline ? 'textarea' : 'input');
    if (field.options) {
      for (const value of field.options) input.add(new globalThis.Option(value, value));
    } else if (!field.multiline) input.type = field.type ?? 'text';
    for (const key of ['min', 'max', 'step', 'required', 'maxLength']) {
      if (field[key] != null) input[key] = field[key];
    }
    input.value = field.value ?? '';
    input.setAttribute('aria-label', field.label);
    const cell = tr.cells[field.column];
    if (!controls.some(control => control.cell === cell)) cell.replaceChildren();
    cell.append(input);
    controls.push({input, cell, key:field.key});
  }
  const actions = tr.cells[tr.cells.length - 1];
  const save = document.createElement('button'), discard = document.createElement('button'), error = document.createElement('span');
  save.textContent = 'Save'; discard.textContent = 'Cancel'; discard.className = 'quiet';
  error.setAttribute('role', 'alert');
  const submit = () => {
    if (!controls.every(({input}) => input.reportValidity())) return;
    try { commit(Object.fromEntries(controls.map(({key,input}) => [key,input.value]))); }
    catch (problem) { error.textContent = problem.message; }
  };
  save.onclick = submit; discard.onclick = cancel;
  tr.onkeydown = event => {
    if (event.key === 'Escape') cancel();
    if (event.key === 'Enter' && event.target.tagName !== 'TEXTAREA' && event.target.tagName !== 'BUTTON') {event.preventDefault();submit();}
  };
  actions.replaceChildren(save, discard, error);
  controls.find(({cell}) => !cell.hidden)?.input.focus();
  return true;
}
