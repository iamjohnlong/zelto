import { locale, t } from "~/i18n";

export type Details = Record<string, unknown>;

const text = (value: unknown) => (typeof value === "string" ? value : "");
const quoted = (value: unknown) => (typeof value === "string" && value ? ` “${value}”` : "");
/** The quoted name of what an action touched, from the first detail that names it. */
const subject = (d: Details) =>
  quoted(
    [d.name, d.title, d.agent, d.app, d.alias, d.client, d.secret, d.apiId, d.to].find(
      (value) => typeof value === "string" && value,
    ),
  );

/**
 * Every audited action: its filter label and how a row says what happened (after the actor's
 * name). Unknown actions fall back to their raw name.
 */
export const ACTIONS: Record<string, { label: string; describe: (details: Details) => string }> = {
  "project.create": {
    get label() {
      return t("auditSection.projectCreated");
    },
    describe: () => t("auditSection.createdTheProject"),
  },
  "member.join": {
    get label() {
      return t("auditSection.memberJoined");
    },
    describe: () => t("auditSection.joinedTheProject"),
  },
  "member.role": {
    get label() {
      return t("auditSection.memberRoleChanged");
    },
    describe: (d) =>
      t("auditSection.changedAMembersRole", { value: d.to ? ` to ${text(d.to)}` : "" }),
  },
  "member.remove": {
    get label() {
      return t("auditSection.memberRemoved");
    },
    describe: (d) => (d.left ? t("auditSection.leftTheProject") : t("auditSection.removedAMember")),
  },
  "role.create": {
    get label() {
      return t("auditSection.roleCreated");
    },
    describe: (d) => t("auditSection.createdTheRole", { name: quoted(d.name) }),
  },
  "role.update": {
    get label() {
      return t("auditSection.roleChanged");
    },
    describe: () => t("auditSection.changedARole"),
  },
  "role.delete": {
    get label() {
      return t("auditSection.roleDeleted");
    },
    describe: (d) => t("auditSection.deletedTheRole", { name: quoted(d.name) }),
  },
  "invitation.create": {
    get label() {
      return t("auditSection.invitationCreated");
    },
    describe: (d) =>
      t("auditSection.invitedAs", {
        email: text(d.email) || "someone",
        role: text(d.role) || t("auditSection.aMember"),
      }),
  },
  "invitation.revoke": {
    get label() {
      return t("auditSection.invitationRevoked");
    },
    describe: () => t("auditSection.revokedAnInvitation"),
  },
  "locales.update": {
    get label() {
      return t("auditSection.localesChanged");
    },
    describe: (d) =>
      t("auditSection.changedTheLocales", {
        value: Array.isArray(d.locales) ? ` to ${d.locales.join(", ")}` : "",
      }),
  },
  "schema.apply": {
    get label() {
      return t("auditSection.schemaChanged");
    },
    describe: (d) =>
      t("auditSection.applied", {
        value:
          typeof d.opCount === "number"
            ? t("auditSection.schema", { opCount: d.opCount })
            : t("auditSection.schemaChanges"),
        title: quoted(d.title),
      }),
  },
  "entry.create": {
    get label() {
      return t("auditSection.entryCreated");
    },
    describe: (d) =>
      t("auditSection.created", {
        value: d.model
          ? t("auditSection.aEntry", { model: text(d.model) })
          : t("auditSection.anEntry"),
      }),
  },
  "entry.publish": {
    get label() {
      return t("common.entryPublished");
    },
    describe: (d) =>
      t("auditSection.publishedAnEntry", { value: d.stage ? ` to ${text(d.stage)}` : "" }),
  },
  "entry.unpublish": {
    get label() {
      return t("common.entryUnpublished");
    },
    describe: (d) =>
      t("auditSection.unpublishedAnEntry", { value: d.stage ? ` from ${text(d.stage)}` : "" }),
  },
  "entry.delete": {
    get label() {
      return t("common.entryDeleted");
    },
    describe: () => t("auditSection.deletedAnEntry"),
  },
  "token.create": {
    get label() {
      return t("auditSection.apiTokenCreated");
    },
    describe: (d) => t("auditSection.createdTheApiToken", { name: quoted(d.name) }),
  },
  "token.revoke": {
    get label() {
      return t("auditSection.apiTokenRevoked");
    },
    describe: (d) => t("auditSection.revokedTheApiToken", { name: quoted(d.name) }),
  },
  "token.update": {
    get label() {
      return t("auditSection.apiTokenIpAllowlistChanged");
    },
    describe: (d) => t("auditSection.changedTheIpAllowlistOfThe", { name: quoted(d.name) }),
  },
  "previewUrl.create": {
    get label() {
      return t("auditSection.previewUrlAdded");
    },
    describe: () => t("auditSection.addedAPreviewUrl"),
  },
  "previewUrl.update": {
    get label() {
      return t("auditSection.previewUrlChanged");
    },
    describe: () => t("auditSection.changedAPreviewUrl"),
  },
  "previewUrl.remove": {
    get label() {
      return t("auditSection.previewUrlRemoved");
    },
    describe: (d) => t("auditSection.removedThePreviewUrl", { name: quoted(d.name) }),
  },
  "previewLink.create": {
    get label() {
      return t("auditSection.previewLinkShared");
    },
    describe: (d) => t("auditSection.sharedThePreviewLink", { name: quoted(d.name) }),
  },
  "previewLink.revoke": {
    get label() {
      return t("auditSection.previewLinkRevoked");
    },
    describe: (d) => t("auditSection.revokedThePreviewLink", { name: quoted(d.name) }),
  },
  "asset.create": {
    get label() {
      return t("common.assetUploaded");
    },
    describe: (d) => t("auditSection.uploadedTheFile", { fileName: quoted(d.fileName) }),
  },
  "asset.delete": {
    get label() {
      return t("common.assetDeleted");
    },
    describe: (d) => t("auditSection.deletedTheFile", { fileName: quoted(d.fileName) }),
  },
  "asset.replace": {
    get label() {
      return t("auditSection.assetFileReplaced");
    },
    describe: (d) => t("auditSection.replacedTheFileOf", { fileName: quoted(d.fileName) }),
  },
  "asset.visibility": {
    get label() {
      return t("auditSection.assetVisibilityChanged");
    },
    describe: (d) =>
      t("auditSection.made", {
        fileName: quoted(d.fileName),
        visibility: String(d.visibility ?? ""),
      }),
  },
  "webhook.create": {
    get label() {
      return t("auditSection.webhookCreated");
    },
    describe: (d) => t("auditSection.createdTheWebhook", { name: quoted(d.name) }),
  },
  "webhook.update": {
    get label() {
      return t("auditSection.webhookChanged");
    },
    describe: (d) =>
      d.rotatedSecret
        ? t("auditSection.rotatedAWebhooksSecret")
        : t("auditSection.changedTheWebhook", { name: quoted(d.name) }),
  },
  "webhook.delete": {
    get label() {
      return t("auditSection.webhookDeleted");
    },
    describe: (d) => t("auditSection.deletedTheWebhook", { name: quoted(d.name) }),
  },
  "preset.create": {
    get label() {
      return t("auditSection.blockPresetCreated");
    },
    describe: (d) => t("auditSection.createdTheBlockPreset", { name: quoted(d.name) }),
  },
  "preset.delete": {
    get label() {
      return t("auditSection.blockPresetDeleted");
    },
    describe: (d) => t("auditSection.deletedTheBlockPreset", { name: quoted(d.name) }),
  },
  "glossary.update": {
    get label() {
      return t("auditSection.glossaryChanged");
    },
    describe: () => t("auditSection.changedTheGlossary"),
  },
  "brandKit.update": {
    get label() {
      return t("auditSection.brandKitChanged");
    },
    describe: () => t("auditSection.changedTheBrandKit"),
  },
  "publicAccess.update": {
    get label() {
      return t("auditSection.publicApiChanged");
    },
    describe: (d) =>
      Array.isArray(d.after) && d.after.length > 0
        ? t("auditSection.madePublic", { count: d.after.length })
        : t("auditSection.turnedPublicApiAccessOff"),
  },
  // Stages (convex/stages.ts)
  "stage.create": {
    get label() {
      return t("auditSection.stageAdded");
    },
    describe: (d) => t("auditSection.addedTheStage", { stage: quoted(d.stage) }),
  },
  "stage.update": {
    get label() {
      return t("auditSection.stageChanged");
    },
    describe: (d) => t("auditSection.changedTheStage", { stage: quoted(d.stage) }),
  },
  "stage.reorder": {
    get label() {
      return t("auditSection.stagesReordered");
    },
    describe: () => t("auditSection.reorderedTheStages"),
  },
  "stage.delete": {
    get label() {
      return t("auditSection.stageDeleted");
    },
    describe: (d) =>
      t("auditSection.deletedTheStage", {
        stage: quoted(d.stage),
        value:
          typeof d.entries === "number" && d.entries > 0
            ? t("auditSection.takingOutOfIt", { entries: d.entries })
            : "",
      }),
  },
  // Versions, trash, duplicate, copy and templates
  "entry.restoreVersion": {
    get label() {
      return t("auditSection.versionRestored");
    },
    describe: (d) =>
      t("auditSection.restoredAnEntryFromIts", {
        value: Array.isArray(d.fields) ? t("auditSection.of", { count: d.fields.length }) : "",
        version:
          d.version === "revision"
            ? t("auditSection.stageRevision", {
                stage: text(d.stage),
                revision: Number(d.revision),
              })
            : d.version === "snapshot"
              ? t("auditSection.draftSnapshot")
              : text(d.version) || "history",
        value2: d.locale ? ` (${text(d.locale)})` : "",
      }),
  },
  // Version retention (convex/versionRetention.ts)
  "versions.retention": {
    get label() {
      return t("auditSection.versionHistoryChanged");
    },
    describe: (d) =>
      typeof d.days === "number"
        ? t("auditSection.setVersionsToBeKept", { days: d.days })
        : t("auditSection.setVersionsToBeKeptForever"),
  },
  "entry.restore": {
    get label() {
      return t("auditSection.entryRestored");
    },
    describe: (d) =>
      t("auditSection.restoredAnEntryFromTheTrash", {
        value: Array.isArray(d.stages) && d.stages.length > 0 ? ` into ${d.stages.join(", ")}` : "",
      }),
  },
  "entry.purge": {
    get label() {
      return t("auditSection.entryDeletedForGood");
    },
    describe: () => t("auditSection.deletedAnEntryFromTheTrash"),
  },
  "entry.duplicate": {
    get label() {
      return t("auditSection.entryDuplicated");
    },
    describe: () => t("auditSection.duplicatedAnEntry"),
  },
  "entry.copy": {
    get label() {
      return t("auditSection.entryCopied");
    },
    describe: () => t("auditSection.copiedAnEntryFromAnotherEnvironment"),
  },
  "template.create": {
    get label() {
      return t("auditSection.entryTemplateCreated");
    },
    describe: (d) =>
      t("auditSection.savedTheTemplate", { model: text(d.model) || "entry", name: quoted(d.name) }),
  },
  "template.delete": {
    get label() {
      return t("auditSection.entryTemplateDeleted");
    },
    describe: (d) =>
      t("auditSection.deletedTheTemplate", {
        model: text(d.model) || "entry",
        name: quoted(d.name),
      }),
  },
  // Scheduling and releases
  "schedule.create": {
    get label() {
      return t("auditSection.publishScheduled");
    },
    describe: (d) =>
      t("auditSection.scheduledAnEntryTo", {
        action: text(d.action) || "publish",
        value:
          typeof d.runAt === "number" ? ` on ${new Date(d.runAt).toLocaleString(locale())}` : "",
      }),
  },
  "schedule.update": {
    get label() {
      return t("auditSection.scheduleMoved");
    },
    describe: (d) =>
      t("auditSection.movedAScheduled", {
        action: text(d.action) || "publish",
        value:
          typeof d.runAt === "number" ? ` to ${new Date(d.runAt).toLocaleString(locale())}` : "",
      }),
  },
  "schedule.cancel": {
    get label() {
      return t("common.scheduleCancelled");
    },
    describe: (d) => t("auditSection.cancelledAScheduled", { action: text(d.action) || "publish" }),
  },
  "schedule.fail": {
    get label() {
      return t("auditSection.scheduledActionFailed");
    },
    describe: (d) =>
      t("auditSection.couldntAnEntryAsScheduled", {
        action: text(d.action) || "publish",
        value: d.message ? `: ${text(d.message)}` : "",
      }),
  },
  "release.create": {
    get label() {
      return t("auditSection.releaseCreated");
    },
    describe: (d) => t("auditSection.createdTheRelease", { name: quoted(d.name) }),
  },
  "release.update": {
    get label() {
      return t("auditSection.releaseChanged");
    },
    describe: (d) => t("auditSection.changedTheRelease", { name: quoted(d.name) }),
  },
  "release.delete": {
    get label() {
      return t("common.releaseDeleted");
    },
    describe: (d) => t("auditSection.deletedTheRelease", { name: quoted(d.name) }),
  },
  "release.merge": {
    get label() {
      return t("auditSection.releasesMerged");
    },
    describe: (d) =>
      t("auditSection.mergedInto", {
        from: quoted(d.from),
        into: quoted(d.into),
        value: typeof d.moved === "number" ? t("auditSection.moved", { moved: d.moved }) : "",
      }),
  },
  "release.schedule": {
    get label() {
      return t("auditSection.releaseScheduled");
    },
    describe: (d) =>
      typeof d.runAt === "number"
        ? t("auditSection.scheduledTheReleaseFor", {
            name: quoted(d.name),
            date: new Date(d.runAt).toLocaleString(locale()),
          })
        : t("auditSection.unscheduledTheRelease", { name: quoted(d.name) }),
  },
  "release.run": {
    get label() {
      return t("auditSection.releaseRun");
    },
    describe: (d) => t("auditSection.ranTheRelease", { name: quoted(d.name) }),
  },
  "release.item.remove": {
    get label() {
      return t("auditSection.releaseEntryRemoved");
    },
    describe: (d) =>
      d.reason
        ? t("auditSection.removedADeletedEntryFromThe", {
            name: quoted(d.name),
            value: ` (${text(d.reason)})`,
          })
        : t("auditSection.removedAnEntryFromTheRelease", { name: quoted(d.name) }),
  },
  // Content freeze and find & replace
  "freeze.create": {
    get label() {
      return t("auditSection.contentFreezeCreated");
    },
    describe: (d) => t("auditSection.createdTheContentFreeze", { name: quoted(d.name) }),
  },
  "freeze.update": {
    get label() {
      return t("auditSection.contentFreezeChanged");
    },
    describe: (d) => t("auditSection.changedTheContentFreeze", { name: quoted(d.name) }),
  },
  "freeze.end": {
    get label() {
      return t("auditSection.contentFreezeEnded");
    },
    describe: (d) => t("auditSection.endedTheContentFreeze", { name: quoted(d.name) }),
  },
  "freeze.delete": {
    get label() {
      return t("auditSection.contentFreezeDeleted");
    },
    describe: (d) => t("auditSection.deletedTheContentFreeze", { name: quoted(d.name) }),
  },
  "freeze.override": {
    get label() {
      return t("auditSection.freezeOverrideGranted");
    },
    describe: (d) =>
      t("auditSection.allowedChangesDuringTheContentFreeze", {
        name: quoted(d.name),
        value: d.note ? `: ${text(d.note)}` : "",
      }),
  },
  "freeze.bypass": {
    get label() {
      return t("auditSection.freezeBypassed");
    },
    describe: (d) =>
      t("auditSection.madeADuringTheContentFreeze", {
        action: text(d.action) || "change",
        value: d.stage ? ` to ${text(d.stage)}` : "",
        name: quoted(d.name),
      }),
  },
  "content.replace": {
    get label() {
      return t("common.findReplace");
    },
    describe: (d) =>
      t("auditSection.replacedWith", {
        find: quoted(d.find),
        replace: quoted(d.replace) || t("auditSection.nothing"),
        value:
          typeof d.replaced === "number"
            ? t("auditSection.matches", {
                replaced: d.replaced,
                value: Array.isArray(d.entries)
                  ? t("auditSection.in", { count: d.entries.length })
                  : "",
              })
            : "",
      }),
  },
  // Content migrations (convex/migrations.ts)
  "migration.apply": {
    get label() {
      return t("auditSection.migrationRun");
    },
    describe: (d) =>
      t("auditSection.ranTheMigration", {
        name: quoted(d.name),
        value:
          typeof d.changed === "number"
            ? t("auditSection.changedCreated", {
                changed: d.changed,
                value: typeof d.created === "number" ? d.created : 0,
                value2: typeof d.failed === "number" && d.failed > 0 ? `, ${d.failed} failed` : "",
              })
            : "",
      }),
  },
  // Review workflows (convex/workflows.ts)
  "workflow.create": {
    get label() {
      return t("auditSection.workflowCreated");
    },
    describe: (d) => t("auditSection.createdTheWorkflow", { name: quoted(d.name) }),
  },
  "workflow.update": {
    get label() {
      return t("auditSection.workflowChanged");
    },
    describe: (d) => t("auditSection.changedTheWorkflow", { name: quoted(d.name) }),
  },
  "workflow.delete": {
    get label() {
      return t("auditSection.workflowDeleted");
    },
    describe: (d) => t("auditSection.deletedTheWorkflow", { name: quoted(d.name) }),
  },
  "entry.transition": {
    get label() {
      return t("auditSection.entryMoved");
    },
    describe: (d) =>
      t("auditSection.movedAnEntryTo", {
        value: d.from ? ` from${quoted(d.from)}` : "",
        to: quoted(d.to),
        value2: d.comment ? `: ${text(d.comment)}` : "",
      }),
  },
  // Persisted queries (convex/persistedQueries.ts)
  "persistedQuery.register": {
    get label() {
      return t("auditSection.persistedQueriesRegistered");
    },
    describe: (d) =>
      t("auditSection.registeredPersisted", {
        number: Number(d.created ?? 0),
        count: Number(d.created ?? 0),
        value:
          Number(d.pruned ?? 0) > 0
            ? t("auditSection.andDeleted", { number: Number(d.pruned) })
            : "",
      }),
  },
  "persistedQuery.delete": {
    get label() {
      return t("auditSection.persistedQueryDeleted");
    },
    describe: (d) => t("auditSection.deletedThePersistedQuery", { name: quoted(d.name) }),
  },
  "persistedQuery.lockdown": {
    get label() {
      return t("auditSection.persistedQueryLockdownChanged");
    },
    describe: (d) =>
      d.enabled
        ? t("auditSection.allowedOnlyPersistedQueries")
        : t("auditSection.allowedAnyQueryAgain"),
  },
  // Studio theming (components/branding, docs/THEMING.md)
  "branding.update": {
    get label() {
      return t("auditSection.themeChanged");
    },
    describe: (d) =>
      d.reset ? t("auditSection.resetTheProjectsTheme") : t("auditSection.changedTheProjectsTheme"),
  },
  // Segments and variants (docs/VARIANTS.md)
  "segment.create": {
    get label() {
      return t("auditSection.segmentAdded");
    },
    describe: (d) => t("auditSection.addedTheSegment", { name: quoted(d.name) }),
  },
  "segment.update": {
    get label() {
      return t("auditSection.segmentChanged");
    },
    describe: (d) => t("auditSection.changedTheSegment", { apiId: quoted(d.apiId) }),
  },
  "segment.delete": {
    get label() {
      return t("auditSection.segmentDeleted");
    },
    describe: (d) => t("auditSection.deletedTheSegment", { name: quoted(d.name) }),
  },
  "variants.settings": {
    get label() {
      return t("auditSection.variantLimitChanged");
    },
    describe: (d) =>
      t("auditSection.allowedVariantsPerEntry", { number: Number(d.maxVariantsPerEntry ?? 0) }),
  },
  "variant.create": {
    get label() {
      return t("auditSection.variantAdded");
    },
    describe: (d) => t("auditSection.addedAVariantToAnEntry", { name: quoted(d.name) }),
  },
  "variant.publish": {
    get label() {
      return t("common.variantPublished");
    },
    describe: (d) =>
      t("auditSection.publishedAVariant", { value: d.stage ? ` to ${text(d.stage)}` : "" }),
  },
  "variant.unpublish": {
    get label() {
      return t("common.variantUnpublished");
    },
    describe: (d) =>
      t("auditSection.unpublishedAVariant", { value: d.stage ? ` from ${text(d.stage)}` : "" }),
  },
  "variant.delete": {
    get label() {
      return t("common.variantDeleted");
    },
    describe: (d) => t("auditSection.deletedAVariant", { name: quoted(d.name) }),
  },
  // Actions whose sentence names one subject: its name, title, agent, app, alias or apiId.
  "agent.approve": {
    get label() {
      return t("auditSection.agentSuggestionApproved");
    },
    describe: (d) => t("auditSection.approvedASuggestionFrom", { name: subject(d) }),
  },
  "agent.cancel": {
    get label() {
      return t("auditSection.agentRunCancelled");
    },
    describe: (d) => t("auditSection.cancelledARunOf", { name: subject(d) }),
  },
  "agent.configure": {
    get label() {
      return t("auditSection.agentConfigured");
    },
    describe: (d) => t("auditSection.configuredTheAgent", { name: subject(d) }),
  },
  "agent.deleteRun": {
    get label() {
      return t("auditSection.agentRunDeleted");
    },
    describe: (d) => t("auditSection.deletedARunOf", { name: subject(d) }),
  },
  "agent.reject": {
    get label() {
      return t("auditSection.agentSuggestionRejected");
    },
    describe: (d) => t("auditSection.rejectedASuggestionFrom", { name: subject(d) }),
  },
  "agent.run": {
    get label() {
      return t("auditSection.agentRunStarted");
    },
    describe: (d) => t("auditSection.ranTheAgent", { name: subject(d) }),
  },
  "aiBudget.update": {
    get label() {
      return t("auditSection.aiBudgetChanged");
    },
    describe: () => t("auditSection.changedTheAiBudgets"),
  },
  "aiModels.update": {
    get label() {
      return t("auditSection.aiModelsChanged");
    },
    describe: () => t("auditSection.changedTheAiModels"),
  },
  "alias.create": {
    get label() {
      return t("auditSection.aliasCreated");
    },
    describe: (d) => t("auditSection.createdTheAlias", { name: subject(d) }),
  },
  "alias.delete": {
    get label() {
      return t("auditSection.aliasDeleted");
    },
    describe: (d) => t("auditSection.deletedTheAlias", { name: subject(d) }),
  },
  "alias.promote": {
    get label() {
      return t("auditSection.aliasPromoted");
    },
    describe: (d) => t("auditSection.promotedTheAlias", { name: subject(d) }),
  },
  "alias.rollback": {
    get label() {
      return t("auditSection.aliasRolledBack");
    },
    describe: (d) => t("auditSection.rolledBackTheAlias", { name: subject(d) }),
  },
  "app.assignField": {
    get label() {
      return t("auditSection.appAssignedToAField");
    },
    describe: (d) => t("auditSection.assignedTheAppToAField", { name: subject(d) }),
  },
  "app.configure": {
    get label() {
      return t("auditSection.appConfigured");
    },
    describe: (d) => t("auditSection.configuredTheApp", { name: subject(d) }),
  },
  "app.install": {
    get label() {
      return t("auditSection.appInstalled");
    },
    describe: (d) => t("auditSection.installedTheApp", { name: subject(d) }),
  },
  "app.uninstall": {
    get label() {
      return t("auditSection.appUninstalled");
    },
    describe: (d) => t("auditSection.uninstalledTheApp", { name: subject(d) }),
  },
  "asset.update": {
    get label() {
      return t("auditSection.assetChanged");
    },
    describe: (d) => t("auditSection.changedTheAsset", { name: subject(d) }),
  },
  "assets.migrate": {
    get label() {
      return t("auditSection.assetStorageMigrationStarted");
    },
    describe: (d) => t("auditSection.startedMovingAssetFiles", { name: subject(d) }),
  },
  "assets.settings": {
    get label() {
      return t("auditSection.assetStorageChanged");
    },
    describe: () => t("auditSection.changedTheAssetStorageSettings"),
  },
  "delivery.purge": {
    get label() {
      return t("auditSection.cdnCachePurged");
    },
    describe: () => t("auditSection.purgedTheCdnCache"),
  },
  "delivery.update": {
    get label() {
      return t("auditSection.deliverySettingsChanged");
    },
    describe: () => t("auditSection.changedTheDeliverySettings"),
  },
  "entry.agentEdit": {
    get label() {
      return t("auditSection.entryEditedByAnAgent");
    },
    describe: (d) => t("auditSection.editedAnEntryThroughAnAgent", { name: subject(d) }),
  },
  "entry.agentUndo": {
    get label() {
      return t("auditSection.agentEditUndone");
    },
    describe: (d) => t("auditSection.undidAnAgentEdit", { name: subject(d) }),
  },
  "entry.move": {
    get label() {
      return t("auditSection.entryMoved");
    },
    describe: (d) => t("auditSection.movedAnEntryInTheHierarchy", { name: subject(d) }),
  },
  "environment.clone": {
    get label() {
      return t("auditSection.environmentCloned");
    },
    describe: (d) => t("auditSection.clonedTheEnvironment", { name: subject(d) }),
  },
  "environment.create": {
    get label() {
      return t("auditSection.environmentCreated");
    },
    describe: (d) => t("auditSection.createdTheEnvironment", { name: subject(d) }),
  },
  "environment.delete": {
    get label() {
      return t("auditSection.environmentDeleted");
    },
    describe: (d) => t("auditSection.deletedTheEnvironment", { name: subject(d) }),
  },
  "environment.update": {
    get label() {
      return t("auditSection.environmentChanged");
    },
    describe: (d) => t("auditSection.changedTheEnvironment", { name: subject(d) }),
  },
  "externalSearch.reindex": {
    get label() {
      return t("auditSection.externalSearchReindexed");
    },
    describe: () => t("auditSection.reindexedTheExternalSearchEngine"),
  },
  "externalSearch.remove": {
    get label() {
      return t("auditSection.externalSearchRemoved");
    },
    describe: () => t("auditSection.removedTheExternalSearchEngine"),
  },
  "externalSearch.update": {
    get label() {
      return t("auditSection.externalSearchChanged");
    },
    describe: () => t("auditSection.changedTheExternalSearchSettings"),
  },
  "oauth.authorize": {
    get label() {
      return t("auditSection.mcpClientAuthorized");
    },
    describe: (d) => t("auditSection.authorizedTheMcpClient", { name: subject(d) }),
  },
  "project.clone": {
    get label() {
      return t("auditSection.projectCloned");
    },
    describe: (d) => t("auditSection.clonedTheProject", { name: subject(d) }),
  },
  "projectTemplate.save": {
    get label() {
      return t("auditSection.projectTemplateSaved");
    },
    describe: (d) => t("auditSection.savedTheProjectAsATemplate", { name: subject(d) }),
  },
  "release.item.add": {
    get label() {
      return t("auditSection.releaseItemAdded");
    },
    describe: (d) => t("auditSection.addedAnItemToARelease", { name: subject(d) }),
  },
  "remoteSource.clearCache": {
    get label() {
      return t("auditSection.remoteSourceCacheCleared");
    },
    describe: (d) => t("auditSection.clearedTheCacheOfTheRemoteSource", { name: subject(d) }),
  },
  "remoteSource.create": {
    get label() {
      return t("auditSection.remoteSourceCreated");
    },
    describe: (d) => t("auditSection.createdTheRemoteSource", { name: subject(d) }),
  },
  "remoteSource.delete": {
    get label() {
      return t("auditSection.remoteSourceDeleted");
    },
    describe: (d) => t("auditSection.deletedTheRemoteSource", { name: subject(d) }),
  },
  "remoteSource.secret": {
    get label() {
      return t("auditSection.remoteSourceSecretChanged");
    },
    describe: (d) => t("auditSection.changedTheRemoteSourceSecret", { name: subject(d) }),
  },
  "remoteSource.update": {
    get label() {
      return t("auditSection.remoteSourceChanged");
    },
    describe: (d) => t("auditSection.changedTheRemoteSource", { name: subject(d) }),
  },
  "semanticSearch.reindex": {
    get label() {
      return t("auditSection.semanticSearchReindexed");
    },
    describe: () => t("auditSection.reindexedSemanticSearch"),
  },
  "semanticSearch.update": {
    get label() {
      return t("auditSection.semanticSearchChanged");
    },
    describe: () => t("auditSection.changedTheSemanticSearchSettings"),
  },
  "task.complete": {
    get label() {
      return t("auditSection.taskCompleted");
    },
    describe: (d) => t("auditSection.completedTheTask", { name: subject(d) }),
  },
  "task.create": {
    get label() {
      return t("auditSection.taskCreated");
    },
    describe: (d) => t("auditSection.createdTheTask", { name: subject(d) }),
  },
  "task.delete": {
    get label() {
      return t("auditSection.taskDeleted");
    },
    describe: (d) => t("auditSection.deletedTheTask", { name: subject(d) }),
  },
  "task.reopen": {
    get label() {
      return t("auditSection.taskReopened");
    },
    describe: (d) => t("auditSection.reopenedTheTask", { name: subject(d) }),
  },
  "task.update": {
    get label() {
      return t("auditSection.taskChanged");
    },
    describe: (d) => t("auditSection.changedTheTask", { name: subject(d) }),
  },
  "term.create": {
    get label() {
      return t("auditSection.termCreated");
    },
    describe: (d) => t("auditSection.createdTheTerm", { name: subject(d) }),
  },
  "term.delete": {
    get label() {
      return t("auditSection.termDeleted");
    },
    describe: (d) => t("auditSection.deletedTheTerm", { name: subject(d) }),
  },
  "term.move": {
    get label() {
      return t("auditSection.termMoved");
    },
    describe: (d) => t("auditSection.movedTheTerm", { name: subject(d) }),
  },
  "term.update": {
    get label() {
      return t("auditSection.termChanged");
    },
    describe: (d) => t("auditSection.changedTheTerm", { name: subject(d) }),
  },
  "translationConnector.create": {
    get label() {
      return t("auditSection.translationConnectorCreated");
    },
    describe: (d) => t("auditSection.createdTheTranslationConnector", { name: subject(d) }),
  },
  "translationConnector.delete": {
    get label() {
      return t("auditSection.translationConnectorDeleted");
    },
    describe: (d) => t("auditSection.deletedTheTranslationConnector", { name: subject(d) }),
  },
  "translationMemory.clear": {
    get label() {
      return t("auditSection.translationMemoryCleared");
    },
    describe: () => t("auditSection.clearedTranslationMemory"),
  },
  "translations.export": {
    get label() {
      return t("auditSection.translationsExported");
    },
    describe: () => t("auditSection.exportedTranslations"),
  },
  "translations.import": {
    get label() {
      return t("auditSection.translationsImported");
    },
    describe: () => t("auditSection.importedTranslations"),
  },
  "validator.create": {
    get label() {
      return t("auditSection.validatorCreated");
    },
    describe: (d) => t("auditSection.createdTheValidator", { name: subject(d) }),
  },
  "validator.delete": {
    get label() {
      return t("auditSection.validatorDeleted");
    },
    describe: (d) => t("auditSection.deletedTheValidator", { name: subject(d) }),
  },
  "validator.update": {
    get label() {
      return t("auditSection.validatorChanged");
    },
    describe: (d) => t("auditSection.changedTheValidator", { name: subject(d) }),
  },
  "warehouseExport.delete": {
    get label() {
      return t("auditSection.warehouseExportRemoved");
    },
    describe: () => t("auditSection.removedTheWarehouseExport"),
  },
  "warehouseExport.update": {
    get label() {
      return t("auditSection.warehouseExportChanged");
    },
    describe: () => t("auditSection.changedTheWarehouseExport"),
  },
};
