(function exposeTaskRetention(root, factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory(require("./task-model.js"));
  else root.TaskRetention = factory(root.TaskModel);
})(typeof globalThis !== "undefined" ? globalThis : this, function createTaskRetention(taskModel) {
  "use strict";

  const POLICY_KEY = "smart_completed_retention";
  const PENDING_KEY = "smart_completed_retention_pending";
  const DAY_MS = 86_400_000;
  const DAYS = { immediate: 0, day: 1, week: 7, month: 30 };

  function normalizeRetentionPolicy(value) {
    if (!value || typeof value !== "object") return null;
    const { mode, days } = value;
    if (typeof mode !== "string") return null;
    if (Object.hasOwn(DAYS, mode)) return { mode };
    if (mode === "custom" && Number.isInteger(days) && days >= 1 && days <= 3650) return { mode, days };
    return null;
  }

  function readRetentionPolicy(storage) {
    try {
      return normalizeRetentionPolicy(JSON.parse(storage.getItem(POLICY_KEY))) || { mode: "month" };
    } catch {
      return { mode: "month" };
    }
  }

  function getRetentionMs(value) {
    const policy = normalizeRetentionPolicy(value) || { mode: "month" };
    const days = policy.mode === "custom" ? policy.days : DAYS[policy.mode];
    return days * DAY_MS;
  }

  function planRetentionCleanup(tasks, policy, now, approvedIds) {
    const kept = new Set(taskModel.pruneCompletedTasks(tasks, now, getRetentionMs(policy)).map(task => task.id));
    const approved = approvedIds && new Set(approvedIds);
    const removed = tasks.filter(task => !kept.has(task.id) && (!approved || approved.has(task.id)));
    const removedIds = new Set(removed.map(task => task.id));
    const next = tasks.filter(task => !removedIds.has(task.id)).map(task => removedIds.has(task.parentId)
      ? { ...task, parentId: null }
      : task);
    return {
      tasks: next,
      removedIds: [...removedIds],
      attachmentOwnerIds: taskModel.buildAttachmentReferences(removed)
        .filter(reference => reference.storageNames.length)
        .map(reference => reference.taskId)
    };
  }

  function validateChange(value) {
    const policy = normalizeRetentionPolicy(value?.policy);
    if (!policy || !Number.isSafeInteger(value.now) || value.now < 0 ||
        !Array.isArray(value.taskIds) || value.taskIds.some(id => typeof id !== "string" || !id)) {
      throw new Error("任务保留提交记录无效");
    }
    return { policy, taskIds: value.taskIds, now: value.now };
  }

  function recoverRetentionChange(storage, persistApprovedCleanup, onInvalid) {
    const raw = storage.getItem(PENDING_KEY);
    if (raw === null) return false;
    let change;
    try {
      change = validateChange(JSON.parse(raw));
    } catch {
      storage.removeItem(PENDING_KEY);
      onInvalid?.();
      return false;
    }
    persistApprovedCleanup(change);
    storage.setItem(POLICY_KEY, JSON.stringify(change.policy));
    storage.removeItem(PENDING_KEY);
    return true;
  }

  function commitRetentionChange(storage, change, persistApprovedCleanup) {
    if (storage.getItem(PENDING_KEY) !== null) throw new Error("还有未完成的保留策略更新");
    storage.setItem(PENDING_KEY, JSON.stringify(validateChange(change)));
    recoverRetentionChange(storage, persistApprovedCleanup);
  }

  return {
    normalizeRetentionPolicy, readRetentionPolicy, getRetentionMs,
    planRetentionCleanup, commitRetentionChange, recoverRetentionChange
  };
});
