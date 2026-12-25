'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAINTENANCE_ACTIONS = Object.freeze({
  resetAccumulation: Object.freeze({ file: 'reset-accumulation.request', label: 'Сброс накоплений' }),
  clearHistory: Object.freeze({ file: 'clear-history.request', label: 'Очистка истории' }),
  deleteAllData: Object.freeze({ file: 'delete-all-data.request', label: 'Удаление всех данных' }),
});

function actionPaths(directory, action) {
  const definition = MAINTENANCE_ACTIONS[action];
  if (!definition) throw new Error('Неизвестное действие обслуживания.');
  const pending = path.join(directory, definition.file);
  return { pending, processing: pending + '.processing' };
}

function readRequestTime(file) {
  try {
    const request = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof request.requestedAt === 'string' ? request.requestedAt : null;
  } catch {
    return null;
  }
}

function enqueueMaintenanceRequest(directory, action, now = new Date()) {
  const { pending, processing } = actionPaths(directory, action);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.existsSync(pending) || fs.existsSync(processing)) {
    throw new Error('Такое действие уже ожидает выполнения или уже выполняется.');
  }
  const temporary = pending + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify({ requestedAt: now.toISOString() }), { mode: 0o600, flag: 'wx' });
    fs.linkSync(temporary, pending);
    fs.unlinkSync(temporary);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
  return { success: true };
}

function cancelMaintenanceRequest(directory, action) {
  let paths;
  try {
    paths = actionPaths(directory, action);
  } catch (error) {
    return { success: false, status: 'invalid', message: error.message };
  }
  try {
    fs.unlinkSync(paths.pending);
    return { success: true, status: 'cancelled', message: 'Отложенное действие отменено.' };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (fs.existsSync(paths.processing)) {
      return { success: false, status: 'processing', message: 'Действие уже началось. Отменить его нельзя.' };
    }
    return { success: false, status: 'not-found', message: 'Ожидающее действие не найдено: возможно, оно уже выполнено или отменено.' };
  }
}

function getMaintenanceStatus(directory) {
  const actions = Object.entries(MAINTENANCE_ACTIONS).map(([id, definition]) => {
    const { pending, processing } = actionPaths(directory, id);
    const isProcessing = fs.existsSync(processing);
    const isPending = !isProcessing && fs.existsSync(pending);
    const file = isProcessing ? processing : (isPending ? pending : null);
    return {
      id,
      label: definition.label,
      status: isProcessing ? 'processing' : (isPending ? 'pending' : 'idle'),
      requestedAt: file ? readRequestTime(file) : null,
    };
  });
  let lastCompleted = null;
  try {
    lastCompleted = JSON.parse(fs.readFileSync(path.join(directory, 'maintenance-last-result.json'), 'utf8'));
  } catch {}
  return { actions, lastCompleted };
}

function recoverInterruptedMaintenanceRequests(directory) {
  for (const id of Object.keys(MAINTENANCE_ACTIONS)) {
    const { pending, processing } = actionPaths(directory, id);
    if (!fs.existsSync(processing) || fs.existsSync(pending)) continue;
    try {
      fs.renameSync(processing, pending);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

function claimMaintenanceRequest(directory, action) {
  const { pending, processing } = actionPaths(directory, action);
  try {
    fs.renameSync(pending, processing);
    return processing;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function finishMaintenanceRequest(directory, action, processing, completedAt = new Date()) {
  const definition = MAINTENANCE_ACTIONS[action];
  const resultFile = path.join(directory, 'maintenance-last-result.json');
  const temporary = resultFile + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify({
    action,
    label: definition.label,
    completedAt: completedAt.toISOString(),
  }), { mode: 0o600 });
  fs.renameSync(temporary, resultFile);
  fs.unlinkSync(processing);
}

function restoreMaintenanceRequest(directory, action, processing) {
  const { pending } = actionPaths(directory, action);
  try {
    if (!fs.existsSync(pending)) fs.renameSync(processing, pending);
    else fs.unlinkSync(processing);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

module.exports = {
  MAINTENANCE_ACTIONS,
  enqueueMaintenanceRequest,
  cancelMaintenanceRequest,
  getMaintenanceStatus,
  recoverInterruptedMaintenanceRequests,
  claimMaintenanceRequest,
  finishMaintenanceRequest,
  restoreMaintenanceRequest,
};
