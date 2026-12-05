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
  runConnectivityCheck: (opts) => ipcRenderer.invoke('net:runConnectivityCheck', opts || {}),
  discoverMdns: () => ipcRenderer.invoke('net:discoverMdns'),
  sendWol: (opts) => ipcRenderer.invoke('net:sendWol', opts || {}),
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

  getPairCodeInfo: () => ipcRenderer.invoke('host:getPairCodeInfo'),
  rotatePairCode: () => ipcRenderer.invoke('host:rotatePairCode'),
  listTrustedDevices: () => ipcRenderer.invoke('host:listTrustedDevices'),
  revokeTrustedDevice: (deviceId) => ipcRenderer.invoke('host:revokeTrustedDevice', deviceId),
  getAuditLog: (limit) => ipcRenderer.invoke('host:getAuditLog', limit),

  getPairApprovalState: () => ipcRenderer.invoke('host:getPairApprovalState'),
  respondPairApproval: (payload) => ipcRenderer.invoke('host:pairApprovalRespond', payload || {}),
  onPairApprovalPending: (cb) => subscribe('pair:pending', cb),

  getReceiveDir: () => ipcRenderer.invoke('host:getReceiveDir'),
  openReceiveDir: () => ipcRenderer.invoke('host:openReceiveDir'),
  listSharedFiles: () => ipcRenderer.invoke('host:listSharedFiles'),
  addSharedFile: (filePath) => ipcRenderer.invoke('host:addSharedFile', filePath),
  removeSharedFile: (id) => ipcRenderer.invoke('host:removeSharedFile', id),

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
