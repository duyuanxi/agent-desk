const test = require('node:test');
const assert = require('node:assert/strict');
const editMenu = require('../src/edit-menu.cjs');

test('editable fields allow paste without a selection and honor clipboard permissions', () => {
  let pasted = false;
  const rows = editMenu({ paste() { pasted = true; } }, {
    isEditable: true, editFlags: { canPaste: true, canCopy: false, canCut: false }
  });
  const item = label => rows.find(row => row.label === label);
  assert.equal(item('复制').enabled, false);
  assert.equal(item('剪切').enabled, false);
  assert.equal(item('粘贴').enabled, true);
  item('粘贴').click();
  assert.equal(pasted, true);
});

test('read-only selections only offer copy', () => {
  const rows = editMenu({}, { isEditable: false, editFlags: { canCopy: true } });
  assert.deepEqual(rows.map(row => row.label), ['复制']);
});
