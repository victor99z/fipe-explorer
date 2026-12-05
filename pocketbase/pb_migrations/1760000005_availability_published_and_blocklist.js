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

  // 1. Enhance carros_temp with published_at, verification timestamps & unavailability metadata
  const carrosCol = findCol("carros_temp");
  if (carrosCol) {
    addFieldIfMissing(carrosCol, new DateField({ name: "published_at" }));
    addFieldIfMissing(carrosCol, new DateField({ name: "last_verified_at" }));
    addFieldIfMissing(carrosCol, new TextField({ name: "unavailable_reason" }));
    addFieldIfMissing(carrosCol, new DateField({ name: "unavailable_at" }));
    addFieldIfMissing(carrosCol, new NumberField({ name: "unavailable_reports_count" }));
    addIndexIfMissing(
      carrosCol,
      "CREATE INDEX idx_carros_published_at ON carros_temp (published_at DESC)",
    );
    addIndexIfMissing(
      carrosCol,
      "CREATE INDEX idx_carros_hidden_status ON carros_temp (is_hidden, listing_status, last_seen_at DESC)",
    );
    app.save(carrosCol);
  }

  // 2. car_blocked_refs (persistent crawler tombstone / blocklist for hidden & dead ads)
  const blockedCol = ensureBaseCollection(
    "car_blocked_refs",
    {
      listRule: ADMIN_RULE,
      viewRule: ADMIN_RULE,
      createRule: ADMIN_RULE,
      updateRule: ADMIN_RULE,
      deleteRule: ADMIN_RULE,
    },
    () => [
      new TextField({ name: "ref", required: true }),
      new TextField({ name: "reason" }),
      new TextField({ name: "carro_id" }),
      new TextField({ name: "created_by" }),
      new AutodateField({ name: "created", onCreate: true, onUpdate: false }),
      new AutodateField({ name: "updated", onCreate: true, onUpdate: true }),
    ],
    ["CREATE UNIQUE INDEX idx_blocked_refs_unique ON car_blocked_refs (ref)"],
  );

  // Backfill existing hidden / unavailable / sold ads into car_blocked_refs
  if (carrosCol && blockedCol) {
    try {
      const toBlock = app.findRecordsByFilter(
        "carros_temp",
        'is_hidden = true || listing_status = "hidden" || listing_status = "unavailable" || listing_status = "sold"',
        "",
        2000,
        0,
      );
      for (const rec of toBlock) {
        if (!rec) continue;
        const ref = (rec.getString("ref") || "").trim();
        if (!ref) continue;
        let exists = null;
        try {
          exists = app.findFirstRecordByFilter("car_blocked_refs", "ref = {:ref}", { ref });
        } catch (_) {
          exists = null;
        }
        if (exists) continue;
        const blockRec = new Record(blockedCol);
        blockRec.set("ref", ref);
        blockRec.set(
          "reason",
          rec.getBool("is_hidden")
            ? "hidden"
            : rec.getString("listing_status") || "unavailable",
        );
        blockRec.set("carro_id", rec.id);
        blockRec.set("created_by", "migration_backfill");
        app.save(blockRec);
      }
    } catch (_) {
      // Non-fatal backfill guard
    }
  }

  // 3. car_availability_reports (public user reports of sold / unavailable ads)
  ensureBaseCollection(
    "car_availability_reports",
    {
      listRule: ADMIN_RULE,
      viewRule: ADMIN_RULE,
      createRule: "",
      updateRule: ADMIN_RULE,
      deleteRule: ADMIN_RULE,
    },
    () => [
      new TextField({ name: "carro_id", required: true }),
      new TextField({ name: "car_ref", required: true }),
      new TextField({ name: "car_title" }),
      new TextField({ name: "reason" }),
      new TextField({ name: "reporter_user" }),
      new TextField({ name: "reporter_fingerprint" }),
      new TextField({ name: "dedup_key", required: true }),
      new TextField({ name: "status" }),
      new TextField({ name: "verification_result" }),
      new DateField({ name: "verified_at" }),
      new AutodateField({ name: "created", onCreate: true, onUpdate: false }),
      new AutodateField({ name: "updated", onCreate: true, onUpdate: true }),
    ],
    [
      "CREATE UNIQUE INDEX idx_avail_report_dedup ON car_availability_reports (dedup_key)",
      "CREATE INDEX idx_avail_report_status ON car_availability_reports (status, created DESC)",
      "CREATE INDEX idx_avail_report_ref ON car_availability_reports (car_ref)",
    ],
  );
}, (app) => {
  // Down migration left intentionally non-destructive
});
