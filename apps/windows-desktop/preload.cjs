const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, handler) {
  if (typeof handler !== 'function') return () => {};
  const wrapped = (_event, payload) => handler(payload);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

contextBridge.exposeInMainWorld('campusDesktop', {
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  copyText: (text) => ipcRenderer.invoke('app:copyText', String(text ?? '')),
  getElevationStatus: () => ipcRenderer.invoke('app:getElevationStatus'),
  restartAsAdmin: () => ipcRenderer.invoke('app:restartAsAdmin'),
  setAutostart: (opts) => ipcRenderer.invoke('app:setAutostart', opts || {}),
  checkFirewall: () => ipcRenderer.invoke('app:checkFirewall'),
  fixFirewall: () => ipcRenderer.invoke('app:fixFirewall'),

  listNics: (opts) => ipcRenderer.invoke('net:listNics', opts || {}),
  parsePairingUri: (rawUri) => ipcRenderer.invoke('client:parseUri', rawUri),

  getHostState: () => ipcRenderer.invoke('host:getState'),
  getHostConfig: () => ipcRenderer.invoke('host:getConfig'),
  updateHostConfig: (partial) => ipcRenderer.invoke('host:updateConfig', partial || {}),
  setPin: (pin) => ipcRenderer.invoke('host:setPin', pin),
  regeneratePin: () => ipcRenderer.invoke('host:regeneratePin'),
  rotateCa: () => ipcRenderer.invoke('host:rotateCa'),
  disconnectAllClients: () => ipcRenderer.invoke('host:disconnectAll'),
  setDisplayRefreshRate: (opts) => ipcRenderer.invoke('host:setDisplayRefreshRate', opts || {}),
  startHost: (opts) => ipcRenderer.invoke('host:start', opts || {}),
  stopHost: () => ipcRenderer.invoke('host:stop'),

  getIndicatorState: () => ipcRenderer.invoke('indicator:getState'),
  onIndicatorUpdate: (cb) => subscribe('indicator:update', cb),

  listDevices: () => ipcRenderer.invoke('devices:list'),
  saveDevice: (device) => ipcRenderer.invoke('devices:save', device),
  deleteDevice: (id) => ipcRenderer.invoke('devices:delete', id),

  getClientState: () => ipcRenderer.invoke('client:getState'),
  connectClient: (opts) => ipcRenderer.invoke('client:connect', opts || {}),
  disconnectClient: () => ipcRenderer.invoke('client:disconnect'),

  onHostStateChanged: (cb) => subscribe('host:stateChanged', cb),
  onHostConfigChanged: (cb) => subscribe('host:configChanged', cb),
  onHostLog: (cb) => subscribe('host:log', cb),
  onClientStateChanged: (cb) => subscribe('client:stateChanged', cb),
  onElevationChanged: (cb) => subscribe('app:elevationChanged', cb),
});
