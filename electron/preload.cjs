'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const call = async (ch, ...args) => {
  const r = await ipcRenderer.invoke(ch, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
const on = (ch) => (fn) => { const h = (_e, ...a) => fn(...a); ipcRenderer.on(ch, h); return () => ipcRenderer.removeListener(ch, h); };

const CHANNELS = [
  'app:state', 'settings:set', 'layout:set',
  'conn:save', 'conn:remove', 'conn:test', 'conn:connect', 'conn:disconnect', 'conn:detect', 'conn:parseUrl', 'conn:pickFile',
  'meta:databases', 'meta:schemas', 'meta:objects', 'meta:columns', 'meta:table', 'meta:partitions', 'meta:allColumns', 'meta:relations', 'meta:sizes', 'meta:info',
  'data:table', 'data:count', 'data:distinct', 'data:query', 'data:source', 'data:explain', 'data:previewEdits', 'data:applyEdits', 'data:cancel', 'data:endSession', 'cache:clear', 'cache:stats',
  'history:list', 'history:clear', 'saved:list', 'saved:save', 'saved:delete', 'tabs:save', 'scripts:text', 'scripts:save', 'scripts:tabs', 'scripts:delete',
  'dump:tools', 'dump:pickOut', 'dump:run', 'dump:cancel', 'transfer:run', 'transfer:cancel', 'export:pick', 'export:run', 'export:cancel',
  'import:pick', 'import:preview', 'import:type', 'import:run', 'import:cancel', 'server:activity', 'server:kill', 'compare:run', 'compare:script',
  'mcp:state', 'mcp:set', 'mcp:activity',
  'agent:status', 'agent:settings', 'agent:list', 'agent:load', 'agent:remove', 'agent:warm', 'agent:send', 'agent:stop', 'agent:answer', 'agent:uiReply',
  'file:save', 'file:binary', 'shell:reveal', 'shell:open', 'clipboard:write', 'clipboard:png',
];
const api = {};
for (const ch of CHANNELS) {
  const [ns, fn] = ch.split(':');
  (api[ns] ||= {})[fn] = (...a) => call(ch, ...a);
}
api.on = {
  menu: on('menu'), connState: on('conn:state'), history: on('history:add'), dumpProgress: on('dump:progress'), transferProgress: on('transfer:progress'),
  exportProgress: on('export:progress'), importProgress: on('import:progress'), compareProgress: on('compare:progress'), dataChanged: on('data:changed'),
  mcpActivity: on('mcp:activity'), mcpError: on('mcp:error'), mcpChanged: on('mcp:changed'), agentEvent: on('agent:event'), agentUi: on('agent:ui'),
};
api.pathOf = (file) => webUtils.getPathForFile(file); // a file dropped on the window
contextBridge.exposeInMainWorld('pelican', api);
