// 麦禾 VPN — preload：只暴露最小的安全 API，不暴露 Node 能力给渲染层。
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('maihe', {
  nodesLoad: () => ipcRenderer.invoke('nodes-load'),
  nodesSave: (nodes) => ipcRenderer.invoke('nodes-save', nodes),
  subscriptionsLoad: () => ipcRenderer.invoke('subscriptions-load'),
  subscriptionsSave: (subs) => ipcRenderer.invoke('subscriptions-save', subs),
  uiStateLoad: () => ipcRenderer.invoke('ui-state-load'),
  uiStateSave: (state) => ipcRenderer.invoke('ui-state-save', state),
  nodeParseLink: (link) => ipcRenderer.invoke('node-parse-link', link),
  nodeParseSubscription: (text) => ipcRenderer.invoke('node-parse-subscription', text),
  subscriptionFetch: (url) => ipcRenderer.invoke('subscription-fetch', url),
  nodeTest: (node) => ipcRenderer.invoke('node-test', node),
  nodeTestAllStart: (nodes) => ipcRenderer.invoke('node-test-all-start', nodes),
  nodeTestAllCancel: () => ipcRenderer.invoke('node-test-all-cancel'),
  exportSave: (opts) => ipcRenderer.invoke('export-save', opts),
  quotaLoad: () => ipcRenderer.invoke('quota-load'),
  quotaSave: (quota) => ipcRenderer.invoke('quota-save', quota),
  vpnStatus: () => ipcRenderer.invoke('vpn-status'),
  vpnConnect: (node) => ipcRenderer.invoke('vpn-connect', node),
  vpnDisconnect: () => ipcRenderer.invoke('vpn-disconnect'),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  showMessage: (opts) => ipcRenderer.invoke('show-message', opts),
  reportError: (message, stack) => ipcRenderer.invoke('report-error', { message, stack }),
  updateCheck: () => ipcRenderer.invoke('update-check'),
  updateRestart: () => ipcRenderer.invoke('update-restart'),
  onVpnState: (cb) => {
    const listener = (_e, state) => cb(state);
    ipcRenderer.on('vpn-state', listener);
    return () => ipcRenderer.removeListener('vpn-state', listener);
  },
  onNodeTestProgress: (cb) => {
    const listener = (_e, p) => cb(p);
    ipcRenderer.on('node-test-progress', listener);
    return () => ipcRenderer.removeListener('node-test-progress', listener);
  },
});
