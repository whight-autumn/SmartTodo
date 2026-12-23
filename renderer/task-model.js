(function exposeTaskModel(root, factory) {
  const recurrenceModel = typeof module !== "undefined" && module.exports
    ? require("./recurrence-model.js")
    : root.RecurrenceModel;
  const api = factory(recurrenceModel);
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.TaskModel = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function createTaskModel(recurrenceModel) {
  if (!recurrenceModel) throw new Error("周期模型加载失败");
  const PRIORITY_WEIGHT = { high: 3, medium: 2, low: 1 };
  const COMPLETED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
  const ATTENTION_WINDOW_MS = 24 * 60 * 60 * 1000;
  const MAX_TASK_ATTACHMENTS = 10;
  const MAX_TASK_ATTACHMENT_BYTES = 20 * 1024 * 1024;
  const TASK_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
  const TASK_RECURRENCE_TYPES = new Set(["none", "daily", "weekly", "monthly", "yearly"]);
  const TASK_EDIT_FIELDS = ["title", "remarks", "priority", "parentId", "remindTime", "recurrenceType", "attachments"];

  function normalizePriority(priority) {
    return typeof priority === "string" && Object.hasOwn(PRIORITY_WEIGHT, priority)
      ? priority
      : "medium";
  }

  function taskNeedsAttention(task, now = Date.now(), effectiveById) {
    if (!task || task.done) return false;
    if (task.pinned || (effectiveById?.get(task.id) ?? normalizePriority(task.priority)) === "high") return true;
    if (!task.remindTime) return false;

    const reminderAt = new Date(task.remindTime).getTime();
    return Number.isFinite(reminderAt) && reminderAt <= now + ATTENTION_WINDOW_MS;
  }

  function compareTasks(a, b, effectiveById) {
    if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
    if (!!a.done !== !!b.done) return a.done ? 1 : -1;
    const priorityDiff = PRIORITY_WEIGHT[effectiveById.get(b.id) ?? normalizePriority(b.priority)]
      - PRIORITY_WEIGHT[effectiveById.get(a.id) ?? normalizePriority(a.priority)];
    if (priorityDiff) return priorityDiff;
    return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
  }

  function normalizeAttachment(raw) {
    if (!raw || !/^[a-zA-Z0-9_-]+$/.test(String(raw.id || ""))) return null;
    if (!/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9]{1,12})?$/.test(String(raw.storageName || ""))) return null;
    const name = String(raw.name || "");
    const size = Number(raw.size);
    const addedAt = Number(raw.addedAt);
    if (!name.trim() || /[\\/:]/.test(name) || !Number.isFinite(size) || size < 0 || size > MAX_TASK_ATTACHMENT_BYTES) return null;
    if (!Number.isFinite(addedAt) || addedAt <= 0) return null;
    const normalized = {
      id: String(raw.id),
      name,
      storageName: String(raw.storageName),
      mimeType: String(raw.mimeType || "application/octet-stream"),
      size,
      addedAt
    };
    if (TASK_ID_PATTERN.test(String(raw.sourceTaskId || ""))) {
      normalized.sourceTaskId = String(raw.sourceTaskId);
    }
    return normalized;
  }

  function getAttachmentOwnerId(task, attachment) {
    const sourceTaskId = String(attachment?.sourceTaskId || "");
    if (TASK_ID_PATTERN.test(sourceTaskId)) return sourceTaskId;
    return String(task?.id || "");
  }

  function buildAttachmentReferences(taskList) {
    const references = new Map();
    (Array.isArray(taskList) ? taskList : []).forEach(task => {
      const taskId = String(task?.id || "");
      if (TASK_ID_PATTERN.test(taskId) && !references.has(taskId)) {
        references.set(taskId, new Set());
      }
    });
    (Array.isArray(taskList) ? taskList : []).forEach(task => {
      (Array.isArray(task?.attachments) ? task.attachments : []).forEach(attachment => {
        const ownerTaskId = getAttachmentOwnerId(task, attachment);
        if (!TASK_ID_PATTERN.test(ownerTaskId)) return;
        if (!references.has(ownerTaskId)) references.set(ownerTaskId, new Set());
        references.get(ownerTaskId).add(String(attachment.storageName || ""));
      });
    });
    return [...references].map(([taskId, storageNames]) => ({
      taskId,
      storageNames: [...storageNames]
    }));
  }

  function normalizeSystemMeta(raw) {
    if (!raw || raw.role !== "recurrence-carryover") return null;
    const sourceTaskId = String(raw.sourceTaskId || "").trim();
    const sourceCycleKey = String(raw.sourceCycleKey || "").trim();
    const sourceCycleEndKey = String(raw.sourceCycleEndKey || sourceCycleKey).trim();
    const missedCount = Number(raw.missedCount);
    if (!sourceTaskId || !sourceCycleKey || !sourceCycleEndKey
      || !Number.isInteger(missedCount) || missedCount < 1) return null;
    return {
      role: "recurrence-carryover",
      sourceTaskId,
      sourceCycleKey,
      sourceCycleEndKey,
      missedCount
    };
  }

  function applyTaskNoteEdit(task, edit, now = Date.now()) {
    const remarks = String(edit?.remarks || "");
    const attachments = (Array.isArray(edit?.attachments) ? edit.attachments : [])
      .map(normalizeAttachment).filter(Boolean).slice(0, MAX_TASK_ATTACHMENTS);
    const currentAttachments = (Array.isArray(task.attachments) ? task.attachments : [])
      .map(normalizeAttachment).filter(Boolean);
    const changed = remarks !== String(task.remarks || "")
      || JSON.stringify(attachments) !== JSON.stringify(currentAttachments);
    return {
      changed,
      task: { ...task, remarks, attachments, updatedAt: changed ? now : (Number(task.updatedAt) || null) }
    };
  }

  function parseTaskReminder(value) {
    if (value == null || value === "") return null;
    if (typeof value !== "string") return undefined;
    const time = new Date(value);
    return Number.isFinite(time.getTime()) ? time.toISOString() : undefined;
  }

  function getTaskEditValues(task) {
    const remindTime = task.remindTime ?? null;
    const recurrence = recurrenceModel.normalizeRecurrence(task.recurrence, remindTime);
    return {
      title: String(task.title || ""),
      remarks: String(task.remarks || ""),
      priority: normalizePriority(task.priority),
      parentId: task.parentId || null,
      remindTime,
      recurrenceType: recurrence.type,
      recurrence,
      attachments: (task.attachments || []).map(normalizeAttachment).filter(Boolean)
    };
  }

  function getTaskEditParentChoices(taskList, taskId) {
    const counts = new Map();
    for (const task of taskList) counts.set(task.id, (counts.get(task.id) || 0) + 1);
    // A unique root has no ancestry and therefore cannot be a descendant.
    return taskList.filter(task => task.id !== taskId && counts.get(task.id) === 1 && !task.done && !task.parentId
      && task.systemMeta?.role !== "recurrence-carryover");
  }

  function planTaskEdit(taskList, taskId, baseline, changes, now = Date.now()) {
    const fail = (field, message) => ({ ok: false, field, message });
    const matches = taskList.filter(item => item.id === taskId);
    if (matches.length !== 1) return fail(null, "任务已不存在或无法唯一识别。");
    const task = matches[0];
    const current = getTaskEditValues(task);
    const next = {};
    const equal = (first, second) => JSON.stringify(first) === JSON.stringify(second);
    for (const field of TASK_EDIT_FIELDS) {
      if (!Object.hasOwn(changes, field)) continue;
      let value = changes[field];
      if (equal(value, baseline[field])) continue;
      if (field === "title") value = String(value ?? "").trim();
      if (field === "parentId") value = value || null;
      if (field === "remindTime") value = parseTaskReminder(value);
      if (equal(value, baseline[field])) continue;
      if (!equal(current[field], baseline[field]) && !equal(value, current[field])) {
        return fail(field, "该字段在编辑期间已更新，请重新打开任务并确认。");
      }
      if (!equal(value, current[field])) next[field] = value;
    }

    if (next.title === "") return fail("title", "请输入任务名称。");
    if (Object.hasOwn(next, "priority") && !Object.hasOwn(PRIORITY_WEIGHT, next.priority)) {
      return fail("priority", "请选择有效的优先级。");
    }
    const parentId = Object.hasOwn(next, "parentId") ? next.parentId : current.parentId;
    if (Object.hasOwn(next, "parentId")) {
      if (task.systemMeta?.role === "recurrence-carryover") {
        return fail("parentId", "上期未完成记录保留原归属。");
      }
      if (parentId && !getTaskEditParentChoices(taskList, taskId).some(parent => parent.id === parentId)) {
        return fail("parentId", "请选择一个有效的进行中主任务。");
      }
      if (parentId && !current.parentId && taskList.some(item => item.parentId === taskId)) {
        return fail("parentId", "请先调整下级任务的归属，再转为子任务。");
      }
    }

    const planChanged = Object.hasOwn(next, "remindTime") || Object.hasOwn(next, "recurrenceType");
    const recurrenceType = next.recurrenceType ?? current.recurrenceType;
    if ((planChanged || Object.hasOwn(next, "parentId")) && parentId && recurrenceType !== "none") {
      return fail("recurrenceType", "请先选择不重复，再转为子任务。");
    }
    if (planChanged) {
      if (current.remindTime !== baseline.remindTime || !equal(current.recurrence, baseline.recurrence)) {
        return fail("remindTime", "提醒计划在编辑期间已更新，请重新打开任务并确认。");
      }
      const remindTime = Object.hasOwn(next, "remindTime") ? next.remindTime : current.remindTime;
      if (!TASK_RECURRENCE_TYPES.has(recurrenceType)) return fail("recurrenceType", "请选择有效的重复规则。");
      if (remindTime === undefined) return fail("remindTime", "请选择有效的提醒时间。");
      if (recurrenceType !== "none" && !remindTime) {
        return fail("remindTime", "请为重复任务设置提醒时间。");
      }
      next.recurrence = recurrenceModel.createEditedRecurrence(recurrenceType, remindTime, now, current);
      if (recurrenceType !== "none") {
        next.remindTime = recurrenceModel.getOccurrenceReminder(next.recurrence, next.recurrence.activeCycleKey);
      }
      delete next.recurrenceType;
    }

    if (!Object.keys(next).length) return { ok: true, changed: false, task };
    const updated = { ...task, ...next, updatedAt: now };
    if (Object.hasOwn(next, "attachments")) {
      updated.attachments = applyTaskNoteEdit(task, {
        remarks: updated.remarks,
        attachments: next.attachments
      }, now).task.attachments;
    }
    return { ok: true, changed: true, task: updated };
  }

  function normalizeTasks(rawTasks) {
    const normalized = (Array.isArray(rawTasks) ? rawTasks : [])
      .map(task => {
        if (!task || !String(task.title || "").trim()) return null;
        const done = !!task.done;
        return {
          id: task.id || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
          title: String(task.title),
          remarks: task.remarks || task.desc || "",
          remindTime: task.remindTime || null,
          priority: normalizePriority(task.priority),
          parentId: task.parentId || null,
          done,
          completedAt: done
            ? Number(task.completedAt) || Number(task.createdAt) || Date.now()
            : null,
          pinned: !!task.pinned,
          createdAt: Number(task.createdAt) || Date.now(),
          updatedAt: Number(task.updatedAt) || null,
          attachments: (Array.isArray(task.attachments) ? task.attachments : [])
            .map(normalizeAttachment).filter(Boolean).slice(0, MAX_TASK_ATTACHMENTS),
          recurrence: recurrenceModel.normalizeRecurrence(task.recurrence, task.remindTime),
          systemMeta: normalizeSystemMeta(task.systemMeta)
        };
      })
      .filter(Boolean);

    const validIds = new Set(normalized.map(task => task.id));
    return normalized.map(task => {
      const parentId = task.parentId && validIds.has(task.parentId) ? task.parentId : null;
      return {
        ...task,
        parentId,
        recurrence: parentId
          ? recurrenceModel.normalizeRecurrence(null)
          : task.recurrence,
        systemMeta: parentId ? task.systemMeta : null
      };
    });
  }

  function buildTaskPriorityIndex(taskList) {
    const source = Array.isArray(taskList) ? taskList : [];
    const byId = new Map(source.filter(task => task?.id).map(task => [task.id, task]));
    const effectiveById = new Map([...byId].map(([id, task]) => [id, normalizePriority(task.priority)]));
    const inheritedIds = new Set();
    const parentByChild = new Map();
    const pendingChildren = new Map();
    const highestChild = new Map();
    const participates = task => task && !task.done && task.systemMeta?.role !== "recurrence-carryover";

    for (const task of byId.values()) {
      const parent = byId.get(task.parentId);
      if (!participates(task) || !participates(parent) || task.id === parent.id) continue;
      parentByChild.set(task.id, parent.id);
      pendingChildren.set(parent.id, (pendingChildren.get(parent.id) || 0) + 1);
    }

    // Process leaves first. A cycle never reaches zero and keeps its manual values.
    const ready = [...byId.keys()].filter(id => !pendingChildren.has(id));
    for (const id of ready) {
      if (highestChild.has(id)) {
        effectiveById.set(id, highestChild.get(id));
        inheritedIds.add(id);
      }
      const parentId = parentByChild.get(id);
      if (parentId === undefined) continue;
      const priority = effectiveById.get(id);
      const previous = highestChild.get(parentId);
      if (previous === undefined || PRIORITY_WEIGHT[priority] > PRIORITY_WEIGHT[previous]) {
        highestChild.set(parentId, priority);
      }
      const remaining = pendingChildren.get(parentId) - 1;
      pendingChildren.set(parentId, remaining);
      if (remaining === 0) ready.push(parentId);
    }
    return { effectiveById, inheritedIds };
  }

  function sortTasks(list, effectiveById = buildTaskPriorityIndex(list).effectiveById) {
    return [...(Array.isArray(list) ? list : [])].sort((a, b) => compareTasks(a, b, effectiveById));
  }

  function findActiveCycleIds(byId) {
    const visited = new Set();
    const cycleIds = new Set();
    for (const task of byId.values()) {
      if (task.done || visited.has(task.id)) continue;
      const path = new Map();
      let current = task;
      while (current && !current.done && !visited.has(current.id)) {
        if (path.has(current.id)) {
          for (const id of [...path.keys()].slice(path.get(current.id))) cycleIds.add(id);
          break;
        }
        path.set(current.id, path.size);
        current = byId.get(current.parentId);
      }
      for (const id of path.keys()) visited.add(id);
    }
    return cycleIds;
  }

  function buildTaskIndex(taskList) {
    const byId = new Map();
    const childrenByParent = new Map();
    const roots = [];
    taskList.forEach(task => {
      byId.set(task.id, task);
      if (task.parentId) {
        if (!childrenByParent.has(task.parentId)) childrenByParent.set(task.parentId, []);
        childrenByParent.get(task.parentId).push(task);
      } else {
        roots.push(task);
      }
    });
    const priority = buildTaskPriorityIndex(taskList);
    roots.sort((a, b) => compareTasks(a, b, priority.effectiveById));
    childrenByParent.forEach((children, parentId) => {
      childrenByParent.set(parentId, sortTasks(children, priority.effectiveById));
    });
    return { byId, roots, childrenByParent, activeCycleIds: findActiveCycleIds(byId), ...priority };
  }

  function markTaskDone(task, done, now = Date.now()) {
    task.done = !!done;
    task.completedAt = task.done ? (Number(task.completedAt) || now) : null;
    return task;
  }

  function pruneCompletedTasks(taskList, now = Date.now(), retentionMs = COMPLETED_RETENTION_MS) {
    const source = Array.isArray(taskList) ? taskList : [];
    const byId = new Map(source.map(task => [task.id, task]));

    function belongsToRecurringTemplate(task) {
      let current = task;
      const visited = new Set();
      while (current && !visited.has(current.id)) {
        if (current.systemMeta?.role === "recurrence-carryover") return false;
        visited.add(current.id);
        if (!current.parentId) {
          return recurrenceModel.normalizeRecurrence(current.recurrence, current.remindTime).type !== "none";
        }
        current = byId.get(current.parentId);
      }
      return false;
    }

    return source.filter(task => {
      if (!task.done || task.completedAt == null) return true;
      if (belongsToRecurringTemplate(task)) return true;
      const completedAt = Number(task.completedAt);
      return !Number.isFinite(completedAt) || now - completedAt < retentionMs;
    });
  }

  function isDescendantOf(task, rootId, byId) {
    let current = task;
    const visited = new Set();
    while (current?.parentId && !visited.has(current.id)) {
      visited.add(current.id);
      if (current.parentId === rootId) return true;
      current = byId.get(current.parentId);
    }
    return false;
  }

  function createCarryoverSnapshot(root, details) {
    return {
      id: details.id,
      title: root.title,
      remarks: root.remarks,
      remindTime: root.remindTime,
      priority: root.priority,
      parentId: root.id,
      done: false,
      completedAt: null,
      pinned: false,
      createdAt: details.createdAt,
      updatedAt: null,
      attachments: root.attachments.map(attachment => ({
        ...attachment,
        sourceTaskId: root.id
      })),
      recurrence: recurrenceModel.normalizeRecurrence(null),
      systemMeta: {
        role: "recurrence-carryover",
        sourceTaskId: root.id,
        sourceCycleKey: details.sourceCycleKey,
        sourceCycleEndKey: details.sourceCycleEndKey,
        missedCount: details.missedCount
      }
    };
  }

  function rollRecurringTasks(taskList, now = Date.now(), makeId) {
    const timestamp = Number(now);
    const effectiveNow = Number.isFinite(timestamp) ? timestamp : Date.now();
    const output = normalizeTasks(taskList).map(task => ({
      ...task,
      attachments: task.attachments.map(attachment => ({ ...attachment })),
      recurrence: { ...task.recurrence },
      systemMeta: task.systemMeta ? { ...task.systemMeta } : null
    }));
    const byId = new Map(output.map(task => [task.id, task]));
    const usedIds = new Set(byId.keys());
    const recurringRoots = output.filter(task => !task.parentId && task.recurrence.type !== "none");
    const rolledTaskIds = [];
    const carryoverIds = [];

    function nextId() {
      let candidate = "";
      for (let attempt = 0; attempt < 10 && (!candidate || usedIds.has(candidate)); attempt += 1) {
        candidate = typeof makeId === "function"
          ? String(makeId() || "")
          : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      }
      if (!candidate || usedIds.has(candidate)) {
        candidate = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
      }
      usedIds.add(candidate);
      return candidate;
    }

    recurringRoots.forEach(root => {
      const type = root.recurrence.type;
      const currentCycleKey = recurrenceModel.getCycleKey(type, effectiveNow);
      const elapsed = recurrenceModel.getCycleDistance(type, root.recurrence.activeCycleKey, currentCycleKey);
      if (!Number.isFinite(elapsed) || elapsed <= 0) return;

      const missedCount = root.done ? Math.max(0, elapsed - 1) : elapsed;
      if (missedCount > 0) {
        const carryoverId = nextId();
        output.push(createCarryoverSnapshot(root, {
          id: carryoverId,
          missedCount,
          sourceCycleKey: root.done
            ? recurrenceModel.offsetCycleKey(type, root.recurrence.activeCycleKey, 1)
            : root.recurrence.activeCycleKey,
          sourceCycleEndKey: recurrenceModel.offsetCycleKey(type, currentCycleKey, -1),
          createdAt: effectiveNow
        }));
        carryoverIds.push(carryoverId);
      }

      output.forEach(task => {
        if (task.id === root.id || task.systemMeta?.role === "recurrence-carryover") return;
        if (isDescendantOf(task, root.id, byId)) {
          task.done = false;
          task.completedAt = null;
        }
      });

      root.done = false;
      root.completedAt = null;
      root.remindTime = recurrenceModel.getOccurrenceReminder(root.recurrence, currentCycleKey);
      root.recurrence.activeCycleKey = currentCycleKey;
      root.recurrence.lastRolledAt = new Date(effectiveNow).toISOString();
      rolledTaskIds.push(root.id);
    });

    return {
      tasks: output,
      changed: rolledTaskIds.length > 0,
      rolledTaskIds,
      carryoverIds
    };
  }

  function getTaskDepth(taskId, byId) {
    let depth = 0;
    const visited = new Set();
    let task = byId.get(taskId);
    while (task && task.parentId && !visited.has(task.id)) {
      visited.add(task.id);
      depth += 1;
      task = byId.get(task.parentId);
    }
    return depth;
  }

  function getVisibleTaskIds(taskList, filter = "active", now = Date.now(), effectiveById) {
    const normalizedTasks = normalizeTasks(taskList);

    if (filter === "completed") {
      return new Set(normalizedTasks.filter(task => task.done).map(task => task.id));
    }

    if (filter !== "attention") {
      return new Set(normalizedTasks.filter(task => !task.done).map(task => task.id));
    }

    const taskMap = new Map(normalizedTasks.map(task => [task.id, task]));
    const visibleIds = new Set();
    const priorities = effectiveById ?? buildTaskPriorityIndex(normalizedTasks).effectiveById;

    normalizedTasks
      .filter(task => taskNeedsAttention(task, now, priorities))
      .forEach(task => {
        let current = task;
        const ancestry = new Set();

        while (current && !current.done && !ancestry.has(current.id)) {
          visibleIds.add(current.id);
          ancestry.add(current.id);
          current = current.parentId ? taskMap.get(current.parentId) : null;
        }
      });

    return visibleIds;
  }

  function getTaskFilterCounts(taskList, now = Date.now(), effectiveById) {
    const normalizedTasks = normalizeTasks(taskList);
    const priorities = effectiveById ?? buildTaskPriorityIndex(normalizedTasks).effectiveById;
    return {
      attention: normalizedTasks.filter(task => taskNeedsAttention(task, now, priorities)).length,
      active: normalizedTasks.filter(task => !task.done).length,
      completed: normalizedTasks.filter(task => task.done).length
    };
  }

  return {
    COMPLETED_RETENTION_MS,
    ATTENTION_WINDOW_MS,
    normalizePriority,
    normalizeAttachment,
    getAttachmentOwnerId,
    buildAttachmentReferences,
    normalizeSystemMeta,
    applyTaskNoteEdit,
    parseTaskReminder,
    getTaskEditValues,
    getTaskEditParentChoices,
    planTaskEdit,
    normalizeTasks,
    buildTaskPriorityIndex,
    sortTasks,
    buildTaskIndex,
    markTaskDone,
    pruneCompletedTasks,
    rollRecurringTasks,
    getTaskDepth,
    taskNeedsAttention,
    getVisibleTaskIds,
    getTaskFilterCounts
  };
});
