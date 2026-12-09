/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const ADMIN_RULE = '@request.auth.role = "admin"';

  function findCol(name) {
    try {
      return app.findCollectionByNameOrId(name);
    } catch (_) {
      return null;
    }
  }

  function addFieldIfMissing(col, field) {
    if (!col.fields.getByName(field.name)) {
      col.fields.add(field);
    }
  }

  function addIndexIfMissing(col, indexSql) {
    const match = indexSql.match(/INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_]+)/i);
    const idxName = match ? match[1] : "";
    if (!idxName) return;
    const exists = (col.indexes || []).some((idx) => idx.includes(idxName));
    if (!exists) {
      col.indexes.push(indexSql);
    }
  }

  function ensureBaseCollection(name, rules, fieldsFactory, indexes) {
    let col = findCol(name);
    if (!col) {
      col = new Collection({
        type: "base",
        name,
        listRule: rules.listRule !== undefined ? rules.listRule : "",
        viewRule: rules.viewRule !== undefined ? rules.viewRule : "",
        createRule: rules.createRule !== undefined ? rules.createRule : ADMIN_RULE,
        updateRule: rules.updateRule !== undefined ? rules.updateRule : ADMIN_RULE,
        deleteRule: rules.deleteRule !== undefined ? rules.deleteRule : ADMIN_RULE,
      });
    } else {
      if (rules.listRule !== undefined) col.listRule = rules.listRule;
      if (rules.viewRule !== undefined) col.viewRule = rules.viewRule;
      if (rules.createRule !== undefined) col.createRule = rules.createRule;
      if (rules.updateRule !== undefined) col.updateRule = rules.updateRule;
      if (rules.deleteRule !== undefined) col.deleteRule = rules.deleteRule;
    }

    for (const field of fieldsFactory()) {
      addFieldIfMissing(col, field);
    }

    if (indexes) {
      for (const idx of indexes) {
        addIndexIfMissing(col, idx);
      }
    }

    app.save(col);
    return col;
  }

  const carrosCol = findCol("carros_temp");
  if (carrosCol) {
    addIndexIfMissing(
      carrosCol,
      "CREATE INDEX idx_carros_verified_status ON carros_temp (is_hidden, listing_status, last_verified_at, last_seen_at)",
    );
    app.save(carrosCol);
  }

  ensureBaseCollection(
    "car_verification_queue",
    {
      listRule: ADMIN_RULE,
      viewRule: ADMIN_RULE,
      createRule: ADMIN_RULE,
      updateRule: ADMIN_RULE,
      deleteRule: ADMIN_RULE,
    },
    () => [
      new TextField({ name: "carro_id", required: true }),
      new TextField({ name: "car_ref", required: true }),
      new TextField({ name: "car_title" }),
      new TextField({ name: "portal" }),
      new TextField({ name: "city" }),
      new NumberField({ name: "price" }),
      new NumberField({ name: "stale_days" }),
      new TextField({ name: "status", required: true }),
      new TextField({ name: "source" }),
      new NumberField({ name: "priority" }),
      new NumberField({ name: "attempts" }),
      new NumberField({ name: "max_attempts" }),
      new TextField({ name: "last_result" }),
      new TextField({ name: "last_reason" }),
      new TextField({ name: "last_error" }),
      new DateField({ name: "enqueued_at" }),
      new DateField({ name: "next_attempt_at" }),
      new DateField({ name: "locked_at" }),
      new DateField({ name: "last_attempt_at" }),
      new DateField({ name: "completed_at" }),
      new AutodateField({ name: "created", onCreate: true, onUpdate: false }),
      new AutodateField({ name: "updated", onCreate: true, onUpdate: true }),
    ],
    [
      "CREATE UNIQUE INDEX idx_verif_queue_ref ON car_verification_queue (car_ref)",
      "CREATE INDEX idx_verif_queue_status_next ON car_verification_queue (status, priority DESC, next_attempt_at ASC)",
      "CREATE INDEX idx_verif_queue_carro ON car_verification_queue (carro_id)",
    ],
  );
}, (app) => {
  // Down migration left intentionally non-destructive
});
