import * as fs from "node:fs";
import * as path from "node:path";
import { dashboardEn, dashboardPt } from "../lib/i18n/dictionaries/dashboard";

describe("dashboard - metadados de atualização", () => {
  it("exibe versão instalada/disponível, canal, resumo, segurança, compatibilidade e rollback", () => {
    const banner = fs.readFileSync(
      path.resolve(__dirname, "..", "app", "(app)", "dashboard", "update-banner.tsx"),
      "utf-8",
    );
    expect(banner).toContain("status.installedTag");
    expect(banner).toContain("status.availableTag");
    expect(banner).toContain("status.channel");
    expect(banner).toContain("status.summary");
    expect(banner).toContain("status.securityUpdate");
    expect(banner).toContain("status.compatibility");
    expect(banner).toContain("status.requiresMigrations");
    expect(banner).toContain("status.rollbackLimitations");
    // O botão continua usando o rollout nativo com SHA exato, nunca git pull.
    expect(banner).toContain('apiFetch("/monitoring/self-update"');
    expect(banner).toContain("targetSha: status.remoteCommit");
    expect(banner).toContain("scripts/rollout-korrelo.sh --apply --target-sha");
    expect(banner).toContain("if (!status.updateAvailable)");
  });

  it("traduções pt/en das novas informações existem e não são iguais", () => {
    const keys = [
      "updateInstalledVersionLabel",
      "updateAvailableVersionLabel",
      "updateChannelLabel",
      "updateChannelStable",
      "updateChannelCandidate",
      "updateCompatibilityLabel",
      "updateCompatible",
      "updateIncompatible",
      "updateCompatibilityUnknown",
      "updateSecurityWarning",
      "updateMigrationsWarning",
      "updateSpecialInstructionsLabel",
      "updateRollbackLimitationsLabel",
    ] as const;
    for (const key of keys) {
      expect(dashboardPt[key].length).toBeGreaterThan(0);
      expect(dashboardEn[key].length).toBeGreaterThan(0);
      expect(dashboardPt[key]).not.toBe(dashboardEn[key]);
    }
  });
});
