module.exports = function editMenu(web, { isEditable, editFlags: flags }) {
  const copy = { label: '复制', accelerator: 'Ctrl+C', enabled: flags.canCopy, click: () => web.copy() };
  if (!isEditable) return [copy];
  return [
    { label: '撤销', accelerator: 'Ctrl+Z', enabled: flags.canUndo, click: () => web.undo() },
    { label: '重做', accelerator: 'Ctrl+Y', enabled: flags.canRedo, click: () => web.redo() },
    { type: 'separator' },
    { label: '剪切', accelerator: 'Ctrl+X', enabled: flags.canCut, click: () => web.cut() },
    copy,
    { label: '粘贴', accelerator: 'Ctrl+V', enabled: flags.canPaste, click: () => web.paste() },
    { label: '删除', enabled: flags.canDelete, click: () => web.delete() },
    { type: 'separator' },
    { label: '全选', accelerator: 'Ctrl+A', enabled: flags.canSelectAll, click: () => web.selectAll() }
  ];
};
