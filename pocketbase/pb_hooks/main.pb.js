/// <reference path="../pb_data/types.d.ts" />

// Seed an admin user account in `users` matching POCKETBASE_EMAIL / POCKETBASE_PASSWORD
// when configured, so the same admin credentials can log into the website UI.
$app.onServe().bindFunc((e) => {
  try {
    const email = ($os.getenv("POCKETBASE_EMAIL") || "").trim();
    const password = $os.getenv("POCKETBASE_PASSWORD") || "";
    if (email && password.length >= 8) {
      const usersCol = $app.findCollectionByNameOrId("users");
      if (usersCol) {
        let existing = null;
        try {
          existing = $app.findAuthRecordByEmail(usersCol, email);
        } catch (_) {
          existing = null;
        }

        if (existing) {
          let dirty = false;
          if (existing.getString("role") !== "admin") {
            existing.set("role", "admin");
            dirty = true;
          }
          if (!existing.getBool("alerts_enabled")) {
            existing.set("alerts_enabled", true);
            dirty = true;
          }
          if (dirty) {
            $app.save(existing);
          }
        } else {
          const rec = new Record(usersCol);
          rec.setEmail(email);
          rec.setPassword(password);
          rec.setVerified(true);
          rec.set("name", "Administrador");
          rec.set("role", "admin");
          rec.set("alerts_enabled", true);
          $app.save(rec);
        }
      }
    }
  } catch (err) {
    console.log("[fipex pb_hooks] admin seed skipped:", err && err.message ? err.message : String(err));
  }

  return e.next();
});

// Defense-in-depth: disallow public self-signup on `users`; accounts must be
// provisioned manually via PocketBase Admin UI (superuser) or by an admin.
onRecordCreateRequest((e) => {
  const isSuperuser = typeof e.hasSuperuserAuth === "function" && e.hasSuperuserAuth();
  const isAdmin = e.auth && typeof e.auth.getString === "function" && e.auth.getString("role") === "admin";
  if (!isSuperuser && !isAdmin) {
    throw new ForbiddenError("Criação pública de contas está desabilitada.");
  }
  return e.next();
}, "users");

// Validate and sanitize incoming public unavailable-listing reports so callers
// cannot spoof portal URLs or pre-confirm statuses.
onRecordCreateRequest((e) => {
  const rec = e.record;
  const carRef = (rec.getString("car_ref") || "").trim();
  const isAllowedUrl =
    /^https:\/\/([a-z0-9-]+\.)?(olx\.com\.br|webmotors\.com\.br)(\/|$)/i.test(carRef);
  if (!isAllowedUrl) {
    throw new BadRequestError("URL de anúncio inválida para denúncia de disponibilidade.");
  }

  const isSuperuser = typeof e.hasSuperuserAuth === "function" && e.hasSuperuserAuth();
  const isAdmin = e.auth && typeof e.auth.getString === "function" && e.auth.getString("role") === "admin";
  if (!isSuperuser && !isAdmin) {
    rec.set("status", "pending");
    rec.set("verification_result", "");
    rec.set("verified_at", "");
  } else if (!rec.getString("status")) {
    rec.set("status", "pending");
  }

  return e.next();
}, "car_availability_reports");

// Auto-update report counter on carros_temp and auto-suppress if threshold reached.
onRecordAfterCreateSuccess((e) => {
  try {
    const report = e.record;
    if (!report || report.getString("status") !== "pending") {
      return e.next();
    }
    if (report.getString("verification_result") === "active") {
      return e.next();
    }

    const carroId = (report.getString("carro_id") || "").trim();
    const carRef = (report.getString("car_ref") || "").trim();
    if (!carroId) return e.next();

    const rawThreshold = parseInt($os.getenv("UNAVAILABLE_REPORT_THRESHOLD") || "2", 10);
    const threshold = Number.isFinite(rawThreshold) && rawThreshold >= 1 ? rawThreshold : 2;

    const totalReports = $app.countRecords(
      "car_availability_reports",
      $dbx.hashExp({ carro_id: carroId }),
    );

    let carro = null;
    try {
      carro = $app.findRecordById("carros_temp", carroId);
    } catch (_) {
      carro = null;
    }

    const refMatches = carro && (carro.getString("ref") || "").trim() === carRef;
    if (!refMatches) {
      return e.next();
    }

    carro.set("unavailable_reports_count", totalReports);
    if (totalReports >= threshold) {
      const nowIso = new Date().toISOString();
      carro.set("listing_status", "unavailable");
      carro.set("unavailable_reason", "community_reported");
      carro.set("unavailable_at", nowIso);
    }
    $app.save(carro);

    if (totalReports >= threshold && carRef) {
      let existingBlock = null;
      try {
        existingBlock = $app.findFirstRecordByFilter("car_blocked_refs", "ref = {:ref}", {
          ref: carRef,
        });
      } catch (_) {
        existingBlock = null;
      }
      if (!existingBlock) {
        const blockedCol = $app.findCollectionByNameOrId("car_blocked_refs");
        if (blockedCol) {
          const blockRec = new Record(blockedCol);
          blockRec.set("ref", carRef);
          blockRec.set("reason", "community_reported");
          blockRec.set("carro_id", carroId);
          blockRec.set("created_by", "pb_hook");
          $app.save(blockRec);
        }
      }
    }
  } catch (err) {
    console.log(
      "[fipex pb_hooks] report threshold sync skipped:",
      err && err.message ? err.message : String(err),
    );
  }
  return e.next();
}, "car_availability_reports");

// Keep car_blocked_refs synchronized whenever carros_temp is hidden, marked unavailable/sold, or restored.
onRecordAfterUpdateSuccess((e) => {
  try {
    const carro = e.record;
    if (!carro) return e.next();
    const ref = (carro.getString("ref") || "").trim();
    if (!ref) return e.next();

    const isHidden = carro.getBool("is_hidden");
    const status = (carro.getString("listing_status") || "active").trim();
    const shouldBlock =
      isHidden ||
      status === "hidden" ||
      status === "unavailable" ||
      status === "sold" ||
      status === "removed";

    let existingBlock = null;
    try {
      existingBlock = $app.findFirstRecordByFilter("car_blocked_refs", "ref = {:ref}", {
        ref,
      });
    } catch (_) {
      existingBlock = null;
    }

    if (shouldBlock) {
      if (!existingBlock) {
        const blockedCol = $app.findCollectionByNameOrId("car_blocked_refs");
        if (blockedCol) {
          const blockRec = new Record(blockedCol);
          blockRec.set("ref", ref);
          blockRec.set("reason", isHidden ? "hidden" : status);
          blockRec.set("carro_id", carro.id);
          blockRec.set("created_by", "carros_temp_sync");
          $app.save(blockRec);
        }
      }
    } else if (!isHidden && status === "active" && existingBlock) {
      $app.delete(existingBlock);
    }
  } catch (err) {
    console.log(
      "[fipex pb_hooks] blocklist sync skipped:",
      err && err.message ? err.message : String(err),
    );
  }
  return e.next();
}, "carros_temp");
