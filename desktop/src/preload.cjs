const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('agentDesk', {
  compactWidth: width => ipcRenderer.invoke('widget:width', width),
  widget: () => ipcRenderer.invoke('widget:state'),
  fold: () => ipcRenderer.invoke('widget:fold'),
  composing: active => ipcRenderer.invoke('widget:composing', active),
  pin: () => ipcRenderer.invoke('widget:pin'),
  hide: () => ipcRenderer.invoke('widget:hide'),
  onWidget: callback => subscribe('widget:changed', callback),
  board: () => ipcRenderer.invoke('board:read'),
  readHandoffs: (agent, id) => ipcRenderer.invoke('handoff:read', agent, id),
  handoffList: () => ipcRenderer.invoke('handoff:list'),
  summarizeHandoff: (agent, id) => ipcRenderer.invoke('handoff:summarize', agent, id),
  refreshProjects: () => ipcRenderer.invoke('projects:refresh'),
  openProjectConversation: (agent, sessionId) => ipcRenderer.invoke('projects:open-conversation', agent, sessionId),
  onBoard: callback => subscribe('board:changed', callback),
  saveIdea: (text, id) => ipcRenderer.invoke('idea:save', text, id),
  moveIdea: (id, archive) => ipcRenderer.invoke('idea:move', id, archive),
  ideaOrganizer: () => ipcRenderer.invoke('idea:organizer'),
  organizeIdea: (provider, text) => ipcRenderer.invoke('idea:organize', provider, text),
  chooseProjectDirectory: mode => ipcRenderer.invoke('idea:directory', mode),
  launchIdea: input => ipcRenderer.invoke('idea:launch', input),
  reopenIdea: id => ipcRenderer.invoke('idea:reopen', id),
  copySkill: () => ipcRenderer.invoke('skill:copy'),
  quotas: () => ipcRenderer.invoke('quota:read'),
  refresh: () => ipcRenderer.invoke('quota:refresh'),
  onQuota: callback => subscribe('quota:changed', callback)
});
