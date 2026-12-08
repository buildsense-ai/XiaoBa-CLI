import * as crypto from 'crypto';
import { isTransientCloudError } from '../bot-definition/transient-error';
import * as fs from 'fs';
import * as path from 'path';
import matter from 'gray-matter';
import type { CatsCoAuthSnapshot } from '../catscompany/local-config';
import {
  createBotDefinitionSyncService,
  type BotDefinitionSyncService,
} from '../bot-definition/service';
import type { BotDefinition, BotSkillRef } from '../bot-definition/types';
import { canonicalizeBotSkillRefs, botSkillRefsEqual } from './canonical';
import {
  BotSkillsCloudConflictError,
  pullCloudBotSkills,
  replaceCloudBotSkills,
  type BotSkillsCloudClientOptions,
  type CloudBotSkills,
} from './cloud-client';
import { BotSkillBaseStore } from './base-store';
import {
  BOT_SKILL_LOCAL_MARKER_FILE,
  MAX_BOT_SKILL_FILE_BYTES,
  computeBotSkillPackageHash,
  isPortablePackagePath,
  readBotSkillLocalMarker,
  scanLocalBotSkill,
  scanBotSkillWorkspace,
  type BotSkillWorkspaceValidationFailure,
  type ScanBotSkillWorkspaceOptions,
  writeBotSkillLocalMarker,
} from './local-manifest';
import { BotPrivateSkillClient } from './private-package-client';
import { Logger } from '../utils/logger';
import { renameBotSkillWorkspaceSync } from './workspace-fs';
import { BotSkillWorkspaceService } from './workspace';
import type {
  BotSkillPackage,
  BotSkillPackageFile,
  BotSkillSyncBase,
  BotSkillSyncBaseEntry,
  LocalBotSkillManifestEntry,
} from './types';
import { applySkillHubLocalMetadata } from '../skillhub/local-skill-metadata';
import { snapshotPendingBotSkillWorkspace } from './pending-snapshot';
import { canonicalizeBotSkillRevocations } from './revocation';

export type BotSkillSyncDirection =
  | 'none'
  | 'local_to_cloud'
  | 'cloud_to_local'
  | 'feature_unavailable';

export type BotSkillApplyStatus =
  | 'applied'
  | 'already_applied'
  /** The workspace is usable, but one or more cloud references are unavailable. */
  | 'degraded'
  | 'deferred'
  | 'failed';

export interface BotSkillDegradedEntry {
  reference: BotSkillRef;
  reason: 'package_unavailable' | 'package_invalid';
}

export interface BotSkillSyncResult {
  botId: string;
  direction: BotSkillSyncDirection;
  /** @deprecated Use observedRevision for new activation decisions. */
  cloudRevision?: number;
  observedRevision?: number;
  desiredRevision?: number;
  appliedRevision?: number;
  applyStatus: BotSkillApplyStatus;
  errorCode?: string;
  skills: BotSkillRef[];
  degradedSkills?: BotSkillDegradedEntry[];
  localPendingEvidence?: {
    path: string;
    fingerprint: string;
    fileCount: number;
    linkCount?: number;
  };
}

export interface BotSkillSyncServiceOptions {
  runtimeRoot: string;
  botId: string;
  auth: CatsCoAuthSnapshot;
  skillsRoot?: string;
  workspaceExisted: boolean;
  fetchImpl?: typeof fetch;
  skillHubBaseUrl?: string;
  definitionService?: BotDefinitionSyncService;
  baseStore?: BotSkillBaseStore;
  privateClient?: BotPrivateSkillClient;
  /** Isolate malformed/unrepresentable packages during a model-only revision. */
  degradeInvalidPackages?: boolean;
}

export interface FinalizePublicBotSkillInput {
  localSkillId: string;
  skillName: string;
  reference: BotSkillRef;
}

export interface FinalizePublicBotSkillOptions {
  publicationWaitMs?: number;
  pollDelayMs?: number;
  sleep?: (delayMs: number) => Promise<void>;
  validateScope?: () => Promise<void> | void;
  /** Chat publication: CAS-replace only this Skill's previously synced reference. */
  bindSelectedReference?: boolean;
  expectedLocalContentHash?: string;
  /** Trusted files captured after publication candidate validation, never tool arguments. */
  publicationFiles?: Array<{ path: string; contentBase64: string }>;
}

export interface PushBotSkillWorkspaceOptions {
  validateScope?: () => Promise<void> | void;
  validateWorkspace?: () => Promise<void> | void;
}

export class BotSkillCloudRestoreError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'BotSkillCloudRestoreError';
    if (options?.cause !== undefined) (this as Error & { cause?: unknown }).cause = options.cause;
  }
}

interface BotSkillRestoreJournal {
  schema: 'xiaoba.bot-skill-restore-journal.v1';
  botId: string;
  skillsRoot: string;
  stage: string;
  backup: string;
  phase:
    | 'prepared'
    | 'backup_pending'
    | 'backed_up'
    | 'activation_pending'
    | 'activated'
    | 'committed';
}

interface BotSkillFinalizeJournal {
  schema: 'xiaoba.bot-skill-finalize-journal.v1';
  botId: string;
  skillsRoot: string;
  skillPath: string;
  localSkillId: string;
  skillName: string;
  previousContentHash: string;
  nextContentHash: string;
  reference: BotSkillRef;
  previousSkill: string;
  nextSkill: string;
  previousMarker: string;
  preserveLocalSource?: boolean;
}

interface PublicFinalizeLocalManifest {
  entries: LocalBotSkillManifestEntry[];
  rejectedLocalSkillIds: ReadonlySet<string>;
}

export class BotSkillSyncService {
  private readonly runtimeRoot: string;
  private readonly botId: string;
  private readonly skillsRoot: string;
  private readonly workspaceExisted: boolean;
  private readonly cloudOptions: BotSkillsCloudClientOptions;
  private readonly definitionService: BotDefinitionSyncService;
  private readonly baseStore: BotSkillBaseStore;
  private readonly privateClient: BotPrivateSkillClient;
  private readonly degradeInvalidPackages: boolean;

  constructor(options: BotSkillSyncServiceOptions) {
    this.runtimeRoot = path.resolve(options.runtimeRoot);
    this.botId = String(options.botId || '').trim();
    if (!/^[A-Za-z0-9_.-]{1,160}$/.test(this.botId)) throw new Error('Invalid Bot ID for Skill sync');
    this.skillsRoot = path.resolve(options.skillsRoot ?? path.join(this.runtimeRoot, 'skills'));
    this.workspaceExisted = options.workspaceExisted;
    this.cloudOptions = {
      botId: this.botId,
      auth: options.auth,
      fetchImpl: options.fetchImpl,
    };
    this.definitionService = options.definitionService
      ?? createBotDefinitionSyncService({ runtimeRoot: this.runtimeRoot });
    this.baseStore = options.baseStore ?? new BotSkillBaseStore(this.runtimeRoot);
    this.privateClient = options.privateClient ?? new BotPrivateSkillClient({
      auth: options.auth,
      botId: this.botId,
      baseUrl: options.skillHubBaseUrl,
      fetchImpl: options.fetchImpl,
    });
    this.degradeInvalidPackages = options.degradeInvalidPackages === true;
  }

  static recoverInterruptedRestore(runtimeRoot: string, botId: string, skillsRoot: string): void {
    const journalPath = restoreJournalPath(runtimeRoot, botId);
    if (!fs.existsSync(journalPath)) return;
    const journal = readRestoreJournal(journalPath, runtimeRoot, botId, skillsRoot);
    if (journal.phase === 'prepared') {
      if (fs.existsSync(journal.stage)) fs.rmSync(journal.stage, { recursive: true, force: true });
      fs.rmSync(journalPath, { force: true });
      return;
    }
    if (journal.phase === 'activated' || journal.phase === 'committed') {
      // The staged workspace was fully downloaded and verified before it became
      // active. Keep it and let the next sync roll metadata forward if a crash
      // happened before Definition/Base were committed.
      if (!fs.existsSync(journal.skillsRoot)) {
        throw new Error('Activated Bot Skill restore is missing its workspace');
      }
      if (fs.existsSync(journal.stage)) fs.rmSync(journal.stage, { recursive: true, force: true });
      if (fs.existsSync(journal.backup)) fs.rmSync(journal.backup, { recursive: true, force: true });
      fs.rmSync(journalPath, { force: true });
      return;
    }
    if (journal.phase === 'activation_pending' && !fs.existsSync(journal.stage)) {
      if (!fs.existsSync(journal.skillsRoot)) {
        throw new Error('Activated Bot Skill restore is missing its workspace');
      }
      if (fs.existsSync(journal.backup)) fs.rmSync(journal.backup, { recursive: true, force: true });
      fs.rmSync(journalPath, { force: true });
      return;
    }
    if (fs.existsSync(journal.skillsRoot) && fs.existsSync(journal.backup)) {
      throw new Error('Interrupted Bot Skill restore has ambiguous active and backup workspaces');
    }
    if (!fs.existsSync(journal.skillsRoot) && fs.existsSync(journal.backup)) {
      renameBotSkillWorkspaceSync(journal.backup, journal.skillsRoot);
    }
    if (fs.existsSync(journal.stage)) fs.rmSync(journal.stage, { recursive: true, force: true });
    fs.rmSync(journalPath, { force: true });
  }

  async sync(): Promise<BotSkillSyncResult> {
    BotSkillSyncService.recoverInterruptedRestore(
      this.runtimeRoot,
      this.botId,
      this.skillsRoot,
    );
    let base = this.baseStore.read(this.botId);
    let local = this.readSyncableLocalManifest(base);
    let cloud: CloudBotSkills | undefined;
    try {
      cloud = await pullCloudBotSkills(this.cloudOptions);
    } catch (error) {
      if (!this.workspaceExisted || !fs.existsSync(this.skillsRoot)) throw error;
      return this.featureUnavailable();
    }
    if (!cloud) {
      if (!fs.existsSync(this.skillsRoot)) fs.mkdirSync(this.skillsRoot, { recursive: true });
      return this.featureUnavailable();
    }

    this.recoverInterruptedFinalizes(cloud);
    base = this.baseStore.read(this.botId);
    local = this.readSyncableLocalManifest(base);

    if (!cloud.definition) {
      if (!this.workspaceExisted && base?.skills.length) {
        const baseRefs = canonicalizeBotSkillRefs(base.skills.map(entry => entry.reference));
        try {
          const recreated = await replaceCloudBotSkills(this.cloudOptions, cloud, baseRefs);
          return this.restoreCloud(recreated);
        } catch (error) {
          if (!(error instanceof BotSkillsCloudConflictError)) throw error;
          const latest = await pullCloudBotSkills(this.cloudOptions);
          if (!latest) throw error;
          return this.restoreCloud(latest);
        }
      }
      return this.pushLocal(local, cloud, base);
    }

    if (!this.workspaceExisted && base) {
      return this.restoreCloud(cloud);
    }

    if (!base) {
      if (!this.workspaceExisted || local.length === 0) {
        if (cloud.skills.length > 0) return this.restoreCloud(cloud);
        if (!fs.existsSync(this.skillsRoot)) fs.mkdirSync(this.skillsRoot, { recursive: true });
        this.acceptCloudDefinition(cloud);
        this.writeBase(cloud, []);
        return {
          botId: this.botId,
          direction: 'none',
          cloudRevision: cloud.revision,
          observedRevision: cloud.revision,
          desiredRevision: cloud.revision,
          appliedRevision: cloud.revision,
          applyStatus: 'already_applied',
          skills: cloud.skills,
        };
      }
      return this.pushLocal(local, cloud, undefined);
    }

    const localChanged = !localMatchesBase(local, base);
    const knownUnavailable = (base.unavailableSkills ?? []).filter(reference => (
      cloud.skills.some(current => botSkillRefEqual(current, reference))
    ));
    const effectiveCloud = filterUnavailableCloudSkills(cloud, knownUnavailable);
    const cloudChanged = !botSkillRefsEqual(effectiveCloud.skills, base.skills.map(entry => entry.reference));
    if (localChanged) {
      return this.pushLocal(local, cloud, base, {
        preserveUnavailableSkills: knownUnavailable,
      });
    }
    if (cloudChanged) {
      return this.restoreCloud(cloud, {
        allowUnavailablePackages: true,
        skipUnavailablePackages: knownUnavailable,
      });
    }
    this.acceptCloudDefinition(effectiveCloud);
    if (
      cloud.revision !== base.definitionRevision
      || !botSkillRefsEqual(knownUnavailable, base.unavailableSkills ?? [])
    ) {
      this.writeBase(cloud, base.skills, knownUnavailable);
    }
    return {
      botId: this.botId,
      direction: 'none',
      cloudRevision: cloud.revision,
      observedRevision: cloud.revision,
      desiredRevision: cloud.revision,
      appliedRevision: cloud.revision,
      applyStatus: knownUnavailable.length > 0 ? 'degraded' : 'already_applied',
      skills: effectiveCloud.skills,
      ...(knownUnavailable.length > 0
        ? {
            degradedSkills: knownUnavailable.map(reference => ({
              reference,
              reason: 'package_unavailable' as const,
            })),
          }
        : {}),
    };
  }

  /**
   * Removes only explicitly owner-revoked refs from Cloud. This path never
   * packages or uploads the remaining local workspace, so retrying a deletion
   * cannot publish unrelated pending local Skills or edits.
   */
  async revokeCloudReferences(revocations: readonly BotSkillRef[]): Promise<BotSkillSyncResult> {
    const revoked = canonicalizeBotSkillRevocations(revocations);
    let cloud = await pullCloudBotSkills(this.cloudOptions);
    if (!cloud?.definition) {
      throw new Error('CatsCo cloud BotDefinition is unavailable; the Skill revocation remains pending.');
    }
    let removedAny = cloud.skills.some(reference => (
      revoked.some(item => botSkillRefEqual(item, reference))
    ));
    const removeRevoked = (skills: readonly BotSkillRef[]) => skills.filter(reference => (
      !revoked.some(item => botSkillRefEqual(item, reference))
    ));

    let desired = removeRevoked(cloud.skills);
    if (!botSkillRefsEqual(desired, cloud.skills)) {
      try {
        cloud = await replaceCloudBotSkills(this.cloudOptions, cloud, desired);
      } catch (error) {
        if (!(error instanceof BotSkillsCloudConflictError)) throw error;
        const latest = await pullCloudBotSkills(this.cloudOptions);
        if (!latest?.definition) throw error;
        cloud = latest;
        removedAny = cloud.skills.some(reference => (
          revoked.some(item => botSkillRefEqual(item, reference))
        ));
        desired = removeRevoked(cloud.skills);
        if (!botSkillRefsEqual(desired, cloud.skills)) {
          cloud = await replaceCloudBotSkills(this.cloudOptions, cloud, desired);
        }
      }
    }

    this.acceptCloudDefinition(cloud);
    const base = this.baseStore.read(this.botId);
    if (base) {
      this.baseStore.write({
        ...base,
        definitionRevision: cloud.revision,
        skills: base.skills.filter(entry => !revoked.some(item => botSkillRefEqual(item, entry.reference))),
        updatedAt: new Date().toISOString(),
      });
    }
    return {
      botId: this.botId,
      direction: 'none',
      cloudRevision: cloud.revision,
      observedRevision: cloud.revision,
      desiredRevision: cloud.revision,
      appliedRevision: cloud.revision,
      applyStatus: removedAny ? 'applied' : 'already_applied',
      skills: cloud.skills,
    };
  }

  /**
   * Explicitly publishes the active local workspace as this Bot's desired
   * Skill set. Unlike sync(), this operation never restores Cloud over Local:
   * the owner has deliberately selected the Runtime workspace as the source.
   */
  async pushWorkspaceToCloud(
    options: PushBotSkillWorkspaceOptions = {},
  ): Promise<BotSkillSyncResult> {
    BotSkillSyncService.recoverInterruptedRestore(
      this.runtimeRoot,
      this.botId,
      this.skillsRoot,
    );
    await options.validateScope?.();
    let base = this.baseStore.read(this.botId);
    let local = this.readLocalManifest();
    if (local.length === 0) {
      throw new Error('The active Bot Skill workspace is empty.');
    }
    const cloud = await pullCloudBotSkills(this.cloudOptions);
    if (!cloud) {
      throw new Error('Bot Skill cloud sync is unavailable.');
    }
    await options.validateScope?.();
    this.recoverInterruptedFinalizes(cloud);
    base = this.baseStore.read(this.botId);
    local = this.readLocalManifest();
    if (local.length === 0) {
      throw new Error('The active Bot Skill workspace became empty before sync.');
    }
    return this.pushLocal(local, cloud, base, {
      validateScope: options.validateScope,
      validateWorkspace: options.validateWorkspace,
    });
  }

  /**
   * Reconciles the formal Skill workspace while a Bot is being activated.
   * The Cloud BotDefinition is authoritative only for the Skills it owns: local
   * changes to those Skills are preserved as evidence and are never uploaded or
   * written back to Cloud. Workspace entries the Definition does not own -
   * operator managed and user authored Skills, plus stray files such as notes -
   * are carried into the restored workspace instead of being deleted.
   *
   * Activation itself writes nothing to Cloud, but a carried entry stays an
   * ordinary local Skill: a later routine sync() or an explicit owner publish
   * can still turn it into a Bot private package. Only the delete-on-activate
   * behaviour changes here, not the established Local to Cloud sync direction.
   */
  async reconcileActivationFromCloudOnly(): Promise<BotSkillSyncResult> {
    try {
      BotSkillSyncService.recoverInterruptedRestore(
        this.runtimeRoot,
        this.botId,
        this.skillsRoot,
      );
      let base = this.baseStore.read(this.botId);
      let local: LocalBotSkillManifestEntry[] = [];
      let localReadable = true;
      try {
        local = this.readLocalManifest();
      } catch {
        localReadable = false;
      }
      let verifiedExisting = Boolean(
        localReadable
        && this.workspaceExisted
        && fs.existsSync(this.skillsRoot)
        && base
        && localMatchesBase(local, base),
      );

      let cloud: CloudBotSkills | undefined;
      try {
        cloud = await pullCloudBotSkills(this.cloudOptions);
      } catch (error) {
        if (verifiedExisting) {
          return this.featureUnavailable({
            appliedRevision: base!.definitionRevision,
            errorCode: isTransientCloudError(error) ? 'cloud_unavailable' : 'cloud_request_rejected',
          });
        }
        throw new BotSkillCloudRestoreError(
          `Bot Skill activation requires Cloud or a verified local workspace: ${errorMessage(error)}`,
          { cause: error },
        );
      }
      if (!cloud?.definition) {
        if (verifiedExisting) {
          return this.featureUnavailable({
            ...(cloud ? { observedRevision: cloud.revision } : {}),
            appliedRevision: base!.definitionRevision,
            errorCode: 'cloud_definition_unavailable',
          });
        }
        throw new BotSkillCloudRestoreError(
          'Bot Skill activation requires a canonical Cloud BotDefinition.',
        );
      }

      if (localReadable) {
        try {
          this.recoverInterruptedFinalizes(cloud);
          base = this.baseStore.read(this.botId);
          local = this.readLocalManifest();
          verifiedExisting = Boolean(this.workspaceExisted && base && localMatchesBase(local, base));
        } catch {
          localReadable = false;
        }
      }
      const workspaceHasEvidence = fs.existsSync(this.skillsRoot)
        && (!localReadable || local.length > 0 || hasWorkspaceEntries(this.skillsRoot));
      const localChanged = !localReadable || (base
        ? !localMatchesBase(local, base)
        : workspaceHasEvidence);

      // An explicit empty Cloud Definition is a valid deletion only when the
      // active workspace still matches its verified Base. Without a Base, or
      // after Local changed, replacing a non-empty workspace with an empty
      // stage would turn a first migration / unresolved edit into silent data
      // removal. Keep Local active and record recoverable evidence instead.
      if (
        cloud.skills.length === 0
        && workspaceHasEvidence
        && (!base || localChanged)
      ) {
        const snapshot = await snapshotPendingBotSkillWorkspace({
          runtimeRoot: this.runtimeRoot,
          botId: this.botId,
          sourcePath: this.skillsRoot,
          recordedSourcePath: this.skillsRoot,
          reason: base ? 'activation_local_changed' : 'activation_without_base',
          ...(base ? { baseRevision: base.definitionRevision } : {}),
          cloudRevision: cloud.revision,
        });
        return {
          ...this.featureUnavailable({
            observedRevision: cloud.revision,
            desiredRevision: cloud.revision,
            errorCode: 'local_workspace_unverified',
          }),
          cloudRevision: cloud.revision,
          localPendingEvidence: {
            path: snapshot.path,
            fingerprint: snapshot.fingerprint,
            fileCount: snapshot.fileCount,
            ...(snapshot.linkCount ? { linkCount: snapshot.linkCount } : {}),
          },
        };
      }

      if (
        verifiedExisting
        && !localChanged
        && base
        && botSkillRefsEqual(cloud.skills, base.skills.map(entry => entry.reference))
      ) {
        this.acceptCloudDefinition(cloud);
        if (cloud.revision !== base.definitionRevision) this.writeBase(cloud, base.skills);
        return {
          botId: this.botId,
          direction: 'none',
          cloudRevision: cloud.revision,
          observedRevision: cloud.revision,
          desiredRevision: cloud.revision,
          appliedRevision: cloud.revision,
          applyStatus: 'already_applied',
          skills: cloud.skills,
        };
      }

      return this.restoreCloud(cloud, {
        preserveLocalOnlyWorkspace: true,
        allowUnavailablePackages: true,
        degradeInvalidPackages: this.degradeInvalidPackages,
        pendingSnapshot: {
          reason: localChanged
            ? base ? 'activation_local_changed' : 'activation_without_base'
            : 'activation_cloud_reconcile',
          ...(base ? { baseRevision: base.definitionRevision } : {}),
        },
      });
    } catch (error) {
      if (error instanceof BotSkillCloudRestoreError) throw error;
      throw new BotSkillCloudRestoreError(
        `Bot Skill Cloud-only activation failed: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }

  /**
   * Reuses an unchanged Skill dimension without reading packages from Cloud.
   * Equality in BotDefinition alone is insufficient: this also proves that the
   * selected Bot owns the active workspace and that every managed package still
   * matches its verified Base entry. Returning undefined deliberately falls
   * through to the strict Cloud-only activation path.
   */
  reuseVerifiedActivation(
    expectedSkills: readonly BotSkillRef[],
    definitionRevision: number,
  ): BotSkillSyncResult | undefined {
    if (!Number.isInteger(definitionRevision) || definitionRevision < 0) {
      throw new Error('Bot Skill reuse requires a valid Definition revision.');
    }
    BotSkillSyncService.recoverInterruptedRestore(
      this.runtimeRoot,
      this.botId,
      this.skillsRoot,
    );
    const workspace = new BotSkillWorkspaceService(this.runtimeRoot, this.skillsRoot);
    workspace.recoverInterruptedSwitch();
    if (workspace.getActiveBotId() !== this.botId) return undefined;
    const base = this.baseStore.read(this.botId);
    if (!this.workspaceExisted || !base || !fs.existsSync(this.skillsRoot)) return undefined;

    let local: LocalBotSkillManifestEntry[];
    try {
      // Only the unchanged Cloud-owned dimension is being reused. Local-only
      // additions must not force a Cloud restore or be scanned/published here.
      // Their normal synchronization remains responsible for validating them.
      local = this.readManagedManifest(base);
    } catch {
      // Refusing reuse is not an activation failure. Strict restore can replace
      // an empty root link safely; nonempty roots retain snapshot protections.
      return undefined;
    }
    const canonicalSkills = canonicalizeBotSkillRefs(expectedSkills);
    if (
      !localMatchesBase(local, base)
      || !botSkillRefsEqual(canonicalSkills, base.skills.map(entry => entry.reference))
    ) {
      return undefined;
    }

    if (base.definitionRevision !== definitionRevision) {
      this.baseStore.write({
        ...base,
        definitionRevision,
        updatedAt: new Date().toISOString(),
      });
    }
    return {
      botId: this.botId,
      direction: 'none',
      cloudRevision: definitionRevision,
      observedRevision: definitionRevision,
      desiredRevision: definitionRevision,
      appliedRevision: definitionRevision,
      applyStatus: 'already_applied',
      skills: canonicalSkills,
    };
  }

  /**
   * Completes the second phase of sharing a local Skill. CatsCo has already
   * bound the public reference to BotDefinition; this method proves that the
   * published package is downloadable and still matches the selected local
   * Skill before making local/Base agree with that public reference.
   */
  async finalizePublicSkill(
    input: FinalizePublicBotSkillInput,
    options: FinalizePublicBotSkillOptions = {},
  ): Promise<BotSkillSyncResult> {
    const localSkillId = String(input.localSkillId || '').trim();
    const skillName = String(input.skillName || '').trim();
    const reference = input.reference;
    if (!/^[A-Za-z0-9._:-]{1,160}$/.test(localSkillId)) {
      throw new Error('A valid local Skill ID is required for public finalization.');
    }
    if (
      reference?.source !== 'skillhub'
      || !String(reference.skillId || '').trim()
      || isPrivateSkillReference(reference.skillId)
      || !String(reference.version || '').trim()
      || !/^[a-f0-9]{64}$/.test(String(reference.contentHash || ''))
    ) {
      throw new Error('A valid public SkillHub reference is required for finalization.');
    }

    BotSkillSyncService.recoverInterruptedRestore(
      this.runtimeRoot,
      this.botId,
      this.skillsRoot,
    );
    const initialCloud = await pullCloudBotSkills(this.cloudOptions);
    if (!initialCloud) throw new Error('Bot Skill cloud sync is unavailable for public finalization.');
    await options.validateScope?.();
    this.recoverInterruptedFinalizes(initialCloud);
    const base = this.baseStore.read(this.botId);
    const localSnapshot = this.readLocalManifestForPublicFinalize(localSkillId);
    const local = localSnapshot.entries;
    const selected = local.find(entry => (
      entry.localSkillId === localSkillId && entry.name === skillName
    ));
    if (!selected) throw new Error('The selected local Skill no longer exists or changed identity.');
    if (options.expectedLocalContentHash && selected.contentHash !== options.expectedLocalContentHash) {
      throw new Error('The selected local Skill changed after its publication was captured.');
    }
    const previousBase = base?.skills.find(entry => entry.localSkillId === localSkillId);
    const assertCloudReference = (cloud: CloudBotSkills): void => {
      const expected = options.bindSelectedReference ? previousBase?.reference : reference;
      if (!cloud.definition || !expected || !cloud.skills.some(item => botSkillRefEqual(item, expected))) {
        throw new Error(options.bindSelectedReference
          ? 'The selected Skill cloud reference changed or is no longer present.'
          : 'The public Skill reference was removed from BotDefinition during finalization.');
      }
      if (options.bindSelectedReference && previousBase && base!.skills.some(entry => (
        entry.localSkillId !== localSkillId && botSkillRefEqual(entry.reference, previousBase.reference)
      ))) throw new Error('The selected cloud reference belongs to multiple local Skills.');
      if (options.bindSelectedReference && cloud.skills.some(item => (
        item.skillId === reference.skillId && !botSkillRefEqual(item, previousBase!.reference)
      ))) throw new Error('The published Skill already has a different reference in this Bot.');
    };
    if (!options.bindSelectedReference && (!initialCloud.definition || !initialCloud.skills.some(item => botSkillRefEqual(item, reference)))) {
      throw new Error('The public Skill reference is not present in the current BotDefinition.');
    }
    assertCloudReference(initialCloud);

    const packageValue = await this.waitForPublicPackage(reference, options);
    const refreshed = this.readLocalManifestForPublicFinalize(localSkillId).entries.find(entry => (
      entry.localSkillId === localSkillId && entry.name === skillName
    ));
    if (!refreshed || refreshed.contentHash !== selected.contentHash) {
      throw new Error('The selected local Skill changed while its public package was being published.');
    }
    const publicationFiles = options.bindSelectedReference && options.publicationFiles
      ? options.publicationFiles.map(file => {
        const bytes = Buffer.from(file.contentBase64, 'base64');
        const canonical = file.path === 'SKILL.md' ? Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n')) : bytes;
        return { path: file.path, size: canonical.length, sha256: crypto.createHash('sha256').update(canonical).digest('hex'), contentBase64: canonical.toString('base64') };
      }) : refreshed.files;
    const preserveLocalSource = computeBotSkillPackageHash(publicationFiles) !== refreshed.contentHash;
    // The service has already proved candidate changes are only supported
    // repairs / the approved description. Verify the public package against
    // that exact candidate, while keeping the author's source bytes intact.
    let publishedMarkdown: string;
    try { publishedMarkdown = publishedSkillMarkdown({ ...refreshed, files: publicationFiles }, packageValue); }
    catch (error) {
      if (preserveLocalSource) throw new Error('The public Skill package does not match the validated publication candidate.');
      throw error;
    }
    const nextSkillMarkdown = preserveLocalSource
      ? fs.readFileSync(path.join(refreshed.path, 'SKILL.md'), 'utf8') : publishedMarkdown;
    const nextLocalContentHash = preserveLocalSource ? refreshed.contentHash : reference.contentHash;
    await options.validateScope?.();
    const currentCloud = await pullCloudBotSkills(this.cloudOptions);
    if (!currentCloud?.definition) {
      throw new Error('The public Skill reference was removed from BotDefinition during finalization.');
    }
    assertCloudReference(currentCloud);
    const readyToWrite = this.readLocalManifestForPublicFinalize(localSkillId).entries.find(entry => (
      entry.localSkillId === localSkillId && entry.name === skillName
    ));
    if (!readyToWrite || readyToWrite.contentHash !== refreshed.contentHash) {
      throw new Error('The selected local Skill changed before public finalization could be committed.');
    }

    // Keep the final local journal/file write behind the same lifecycle fence as
    // the cloud checks. Once this synchronous block starts, no JS shutdown hook
    // can interleave between its individual filesystem writes.
    await options.validateScope?.();
    const skillFile = path.join(readyToWrite.path, 'SKILL.md');
    const markerFile = path.join(readyToWrite.path, BOT_SKILL_LOCAL_MARKER_FILE);
    const previousSkill = fs.readFileSync(skillFile, 'utf8');
    const previousMarker = fs.readFileSync(markerFile, 'utf8');
    const previousMarkerValue = readBotSkillLocalMarker(readyToWrite.path);
    const journal: BotSkillFinalizeJournal = {
      schema: 'xiaoba.bot-skill-finalize-journal.v1',
      botId: this.botId,
      skillsRoot: this.skillsRoot,
      skillPath: readyToWrite.path,
      localSkillId,
      skillName,
      previousContentHash: readyToWrite.contentHash,
      nextContentHash: nextLocalContentHash,
      reference,
      previousSkill,
      nextSkill: nextSkillMarkdown,
      previousMarker,
      ...(preserveLocalSource ? { preserveLocalSource: true } : {}),
    };
    let bindingAttempted = false;
    try {
      this.writeFinalizeJournal(journal);
      if (!preserveLocalSource) writeTextFileAtomically(skillFile, nextSkillMarkdown);
      writeBotSkillLocalMarker(readyToWrite.path, {
        schema: 'xiaoba.bot-skill-local.v1',
        localSkillId,
        reference,
        origin: previousMarkerValue?.origin ?? readyToWrite.origin ?? {
          skillId: reference.skillId,
          version: reference.version,
        },
      });

      const updatedSnapshot = this.readLocalManifestForPublicFinalize(localSkillId);
      const updatedLocal = updatedSnapshot.entries;
      const updated = updatedLocal.find(entry => entry.localSkillId === localSkillId);
      if (
        !updated
        || updated.contentHash !== nextLocalContentHash
        || !readBotSkillLocalMarker(updated.path)?.reference
        || !botSkillRefEqual(readBotSkillLocalMarker(updated.path)!.reference!, reference)
      ) {
        throw new Error('The local Skill does not match the published SkillHub package.');
      }
      await options.validateScope?.();
      if (options.bindSelectedReference) {
        // Never upload or publish unrelated workspace edits. A stale revision
        // fails closed; it is not retried with a broader local-wins merge.
        bindingAttempted = true;
        const bound = await replaceCloudBotSkills(this.cloudOptions, currentCloud, currentCloud.skills.map(item => (
          botSkillRefEqual(item, previousBase!.reference) ? reference : item
        )));
        await options.validateScope?.();
        const verified = this.readLocalManifestForPublicFinalize(localSkillId).entries.find(entry => entry.localSkillId === localSkillId);
        if (!verified || verified.contentHash !== nextLocalContentHash) throw new Error('The local Skill changed while its cloud reference was being committed.');
        // Only the selected Base entry is reconciled. Retain the old revision
        // so unrelated remote edits still pass through normal activation.
        this.writeBase({ ...bound, revision: base!.definitionRevision }, base!.skills.map(entry => entry.localSkillId === localSkillId
          ? { ...entry, contentHash: nextLocalContentHash, reference }
          : entry), base!.unavailableSkills);
        this.removeFinalizeJournal(localSkillId);
        return { botId: this.botId, direction: 'local_to_cloud', cloudRevision: bound.revision,
          observedRevision: bound.revision, desiredRevision: bound.revision, applyStatus: 'deferred', skills: bound.skills };
      }
      const result = await this.pushLocal(updatedLocal, currentCloud, base, {
        requiredCloudReference: reference,
        preserveBaseLocalSkillIds: updatedSnapshot.rejectedLocalSkillIds,
        validateScope: options.validateScope,
      });
      try {
        this.removeFinalizeJournal(localSkillId);
      } catch {
        // A committed journal safely rolls forward and will be removed on next sync.
      }
      return result;
    } catch (error) {
      // A network/verification failure after CAS may have committed remotely.
      // Retain the journal and let recovery inspect the actual cloud reference.
      if (bindingAttempted && !(error instanceof BotSkillsCloudConflictError)) throw error;
      try {
        if (!preserveLocalSource && (!options.bindSelectedReference || fs.readFileSync(skillFile, 'utf8') === nextSkillMarkdown)) {
          writeTextFileAtomically(skillFile, previousSkill);
        }
        writeTextFileAtomically(markerFile, previousMarker);
        this.removeFinalizeJournal(localSkillId);
      } catch (rollbackError) {
        throw new Error(
          `The public Skill failed local verification and rollback failed: ${errorMessage(rollbackError)}`,
        );
      }
      throw error;
    }
  }

  private recoverInterruptedFinalizes(cloud: CloudBotSkills): void {
    const directory = finalizeJournalDirectory(this.runtimeRoot, this.botId);
    if (!fs.existsSync(directory)) return;
    const journals = fs.readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => readFinalizeJournal(
        path.join(directory, entry.name),
        this.runtimeRoot,
        this.botId,
        this.skillsRoot,
      ));
    for (const journal of journals) {
      const current = this.readLocalManifest().find(entry => (
        entry.localSkillId === journal.localSkillId
      ));
      if (!current) {
        // A deletion after the interruption is a local user decision. Let the
        // regular Base rules decide whether it propagates or is restored.
        this.removeFinalizeJournal(journal.localSkillId);
        continue;
      }
      const markerFile = path.join(current.path, BOT_SKILL_LOCAL_MARKER_FILE);
      const cloudHasReference = cloud.skills.some(item => botSkillRefEqual(item, journal.reference));
      const identityChanged = current.name !== journal.skillName
        || path.resolve(current.path) !== journal.skillPath;
      const writePublicMarker = (): void => {
        const previousMarker = JSON.parse(journal.previousMarker) as {
          origin?: { skillId: string; version: string };
        };
        writeBotSkillLocalMarker(current.path, {
          schema: 'xiaoba.bot-skill-local.v1',
          localSkillId: journal.localSkillId,
          reference: journal.reference,
          origin: previousMarker.origin ?? current.origin ?? {
            skillId: journal.reference.skillId,
            version: journal.reference.version,
          },
        });
      };
      if (identityChanged) {
        // A rename or move after the interruption wins over the pending finalize.
        writeTextFileAtomically(markerFile, journal.previousMarker);
      } else if (current.contentHash === journal.nextContentHash && cloudHasReference) {
        writePublicMarker();
        if (journal.preserveLocalSource) {
          const base = this.baseStore.read(this.botId);
          if (!base?.skills.some(entry => entry.localSkillId === journal.localSkillId)) {
            throw new Error('The repaired publication source has no synchronized Base entry.');
          }
          // Base.contentHash describes the unchanged author source; the
          // reference contentHash describes the verified public candidate.
          // Recording both prevents a routine sync from privately reuploading
          // source bytes merely because publication repaired its upload copy.
          this.writeBase({ ...cloud, revision: base.definitionRevision }, base.skills.map(entry => entry.localSkillId === journal.localSkillId
            ? { ...entry, contentHash: current.contentHash, reference: journal.reference }
            : entry), base.unavailableSkills);
        }
      } else if (current.contentHash === journal.previousContentHash) {
        if (cloudHasReference) {
          writeTextFileAtomically(path.join(current.path, 'SKILL.md'), journal.nextSkill);
          const rolledForward = this.readLocalManifest().find(entry => (
            entry.localSkillId === journal.localSkillId && entry.name === journal.skillName
          ));
          if (!rolledForward || rolledForward.contentHash !== journal.nextContentHash) {
            writeTextFileAtomically(path.join(current.path, 'SKILL.md'), journal.previousSkill);
            writeTextFileAtomically(markerFile, journal.previousMarker);
            this.removeFinalizeJournal(journal.localSkillId);
            throw new Error('Interrupted public Skill finalization could not be rolled forward safely.');
          }
          writePublicMarker();
        } else {
          writeTextFileAtomically(markerFile, journal.previousMarker);
        }
      } else if (current.contentHash === journal.nextContentHash) {
        writeTextFileAtomically(path.join(current.path, 'SKILL.md'), journal.previousSkill);
        writeTextFileAtomically(markerFile, journal.previousMarker);
        const rolledBack = this.readLocalManifest().find(entry => (
          entry.localSkillId === journal.localSkillId && entry.name === journal.skillName
        ));
        if (!rolledBack || rolledBack.contentHash !== journal.previousContentHash) {
          throw new Error('Interrupted public Skill finalization could not be rolled back safely.');
        }
      } else {
        // A user edit after the interruption wins. Restore only the internal marker
        // so the edited workspace is uploaded as a new private snapshot normally.
        writeTextFileAtomically(markerFile, journal.previousMarker);
      }
      this.removeFinalizeJournal(journal.localSkillId);
    }
  }

  private writeFinalizeJournal(journal: BotSkillFinalizeJournal): void {
    const filePath = finalizeJournalPath(this.runtimeRoot, this.botId, journal.localSkillId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeTextFileAtomically(filePath, `${JSON.stringify(journal, null, 2)}\n`);
  }

  private removeFinalizeJournal(localSkillId: string): void {
    const filePath = finalizeJournalPath(this.runtimeRoot, this.botId, localSkillId);
    fs.rmSync(filePath, { force: true });
    const directory = path.dirname(filePath);
    try {
      if (fs.existsSync(directory) && fs.readdirSync(directory).length === 0) {
        fs.rmdirSync(directory);
      }
    } catch {
      // An empty journal directory is harmless, and another finalization may use it.
    }
  }

  private featureUnavailable(options: {
    observedRevision?: number;
    desiredRevision?: number;
    appliedRevision?: number;
    errorCode?: string;
  } = {}): BotSkillSyncResult {
    return {
      botId: this.botId,
      direction: 'feature_unavailable',
      applyStatus: 'deferred',
      ...(options.observedRevision !== undefined
        ? { cloudRevision: options.observedRevision }
        : {}),
      ...options,
      skills: this.definitionService.read(this.botId)?.skills ?? [],
    };
  }

  private readLocalManifest(
    options: ScanBotSkillWorkspaceOptions = {},
  ): LocalBotSkillManifestEntry[] {
    if (!fs.existsSync(this.skillsRoot)) {
      if (this.workspaceExisted) {
        throw new Error('The active Bot Skill workspace disappeared unexpectedly.');
      }
      return [];
    }
    return scanBotSkillWorkspace(this.skillsRoot, options);
  }

  private readManagedManifest(base: BotSkillSyncBase): LocalBotSkillManifestEntry[] {
    const root = path.resolve(this.skillsRoot);
    const rootStats = fs.lstatSync(root);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
      throw new Error('Bot Skill workspace is not a safe directory.');
    }
    return base.skills.map(entry => {
      // The portable-path validator normalizes backslashes, but the ancestor
      // walk below splits canonical '/' paths. Reject aliases before that walk.
      if (!isPortablePackagePath(entry.installName) || entry.installName.includes('\\')) {
        throw new Error('Managed Bot Skill install path is invalid.');
      }
      const skillRoot = path.resolve(root, entry.installName);
      if (!isContainedPath(root, skillRoot)) {
        throw new Error('Managed Bot Skill install path leaves the workspace.');
      }
      // lstat every ancestor: checking only the final directory would follow a
      // symlinked namespace and let package verification read outside root.
      let directory = root;
      for (const segment of entry.installName.split('/')) {
        directory = path.join(directory, segment);
        const stats = fs.lstatSync(directory);
        if (stats.isSymbolicLink() || !stats.isDirectory()) {
          throw new Error(`Managed Bot Skill path is not a safe directory: ${entry.installName}`);
        }
      }
      return scanLocalBotSkill(skillRoot, root, { writeMarker: false });
    });
  }

  private readLocalManifestForPublicFinalize(
    selectedLocalSkillId: string,
  ): PublicFinalizeLocalManifest {
    const rejected: BotSkillWorkspaceValidationFailure[] = [];
    const entries = this.readLocalManifest({
      onValidationFailure: failure => rejected.push(failure),
    });
    const selectedFailure = rejected.find(entry => entry.localSkillId === selectedLocalSkillId);
    if (selectedFailure) throw selectedFailure.error;
    return {
      entries,
      rejectedLocalSkillIds: new Set(rejected.map(entry => entry.localSkillId)),
    };
  }

  /**
   * Routine sync reads the workspace through this helper. A single Skill the
   * package validator rejects for its packaged size - too many files, or a file
   * past the size limit - must not wedge every later sync: the entry is reported
   * and skipped so the remaining Skills, the Base record and the Cloud Definition
   * still converge. A skipped entry is never treated as Cloud owned, so a restore
   * keeps it on disk. Broken content still fails loudly, and the owner-facing
   * publish paths keep the strict read, because that owner asked to publish this
   * workspace and needs to see the validation error.
   *
   * Skipping is only safe for a Skill this Bot's Definition cannot own. A skipped
   * entry disappears from the local manifest, and pushLocal builds the next
   * Definition from that manifest plus the Base entries it is told to preserve, so
   * dropping a Cloud-owned entry here would silently remove its reference from the
   * Definition and make every other device uninstall it. Without a Base there is
   * no way to prove the entry is local-only either, so both cases keep failing.
   *
   * Ownership is not a question of the install path alone. Base correlates its
   * entries with local Skills by localSkillId, and a renamed Cloud-owned Skill
   * keeps the marker id of its original install, so a moved directory still
   * belongs to the Definition and both signals have to block the skip.
   */
  private readSyncableLocalManifest(
    base: BotSkillSyncBase | undefined,
  ): LocalBotSkillManifestEntry[] {
    const rejected: BotSkillWorkspaceValidationFailure[] = [];
    const entries = this.readLocalManifest({
      onValidationFailure: failure => rejected.push(failure),
    });
    const cloudOwned = new Set(cloudOwnedSkillRoots(this.skillsRoot, base));
    const cloudOwnedLocalIds = new Set(
      (base?.skills ?? []).map(entry => entry.localSkillId),
    );
    const blocking = rejected.find(failure => (
      failure.error.kind !== 'package-limit'
      || !base
      || cloudOwned.has(path.resolve(failure.path))
      || cloudOwnedLocalIds.has(failure.localSkillId)
    ));
    if (blocking) throw blocking.error;
    reportSkippedLocalSkills(rejected);
    return entries;
  }

  private async pushLocal(
    local: LocalBotSkillManifestEntry[],
    initialCloud: CloudBotSkills,
    base: BotSkillSyncBase | undefined,
    options: {
      preserveBaseLocalSkillIds?: ReadonlySet<string>;
      preserveUnavailableSkills?: readonly BotSkillRef[];
      requiredCloudReference?: BotSkillRef;
      validateScope?: () => Promise<void> | void;
      validateWorkspace?: () => Promise<void> | void;
    } = {},
  ): Promise<BotSkillSyncResult> {
    if (
      options.requiredCloudReference
      && !initialCloud.skills.some(item => botSkillRefEqual(item, options.requiredCloudReference!))
    ) {
      throw new Error('The public Skill reference is no longer present in BotDefinition.');
    }
    const previousByLocalID = new Map(base?.skills.map(entry => [entry.localSkillId, entry]) ?? []);
    const nextEntries: BotSkillSyncBaseEntry[] = (base?.skills ?? []).filter(entry => (
      options.preserveBaseLocalSkillIds?.has(entry.localSkillId)
      && initialCloud.skills.some(reference => botSkillRefEqual(reference, entry.reference))
    ));
    const pendingMarkers: Array<{
      path: string;
      marker: Parameters<typeof writeBotSkillLocalMarker>[1];
    }> = [];
    for (const entry of local) {
      const previous = previousByLocalID.get(entry.localSkillId);
      let reference: BotSkillRef | undefined;
      const markerChanged = Boolean(
        entry.reference
        && (!previous || !botSkillRefEqual(entry.reference, previous.reference)),
      );
      if (entry.reference && markerChanged) {
        try {
          const existing = await this.privateClient.download(entry.reference);
          if (existing.contentHash === entry.contentHash) reference = entry.reference;
        } catch (error: any) {
          if (![400, 404].includes(Number(error?.status))) throw error;
          if (!isPrivateSkillReference(entry.reference.skillId)) throw error;
        }
      }
      if (!reference && previous?.contentHash === entry.contentHash) {
        reference = previous.reference;
      } else if (!reference && entry.reference && !markerChanged) {
        reference = entry.reference;
      }
      if (!reference && entry.origin && !isPrivateSkillReference(entry.origin.skillId)) {
        const publicReference: BotSkillRef = {
          source: 'skillhub',
          skillId: entry.origin.skillId,
          version: entry.origin.version,
          contentHash: entry.contentHash,
        };
        try {
          const installed = await this.privateClient.download(publicReference);
          if (installed.source === 'public') reference = publicReference;
        } catch (error: any) {
          const isExpectedPublicMismatch = (
            [400, 404].includes(Number(error?.status))
            || error?.message === 'SkillHub package does not match the BotDefinition contentHash.'
          );
          if (!isExpectedPublicMismatch) throw error;
        }
      }
      if (!reference) {
        await options.validateScope?.();
        const uploaded = await this.privateClient.upsert(entry);
        if (uploaded.contentHash !== entry.contentHash) {
          throw new Error(`SkillHub returned a mismatched content hash for ${entry.name}`);
        }
        reference = {
          source: 'skillhub',
          ...uploaded.reference,
          contentHash: uploaded.contentHash,
        };
      }
      const marker = readBotSkillLocalMarker(entry.path);
      pendingMarkers.push({
        path: entry.path,
        marker: {
          schema: 'xiaoba.bot-skill-local.v1',
          localSkillId: entry.localSkillId,
          reference,
          origin: marker?.origin ?? entry.origin ?? {
            skillId: reference.skillId,
            version: reference.version,
          },
        },
      });
      nextEntries.push({
        localSkillId: entry.localSkillId,
        name: entry.name,
        installName: entry.installName,
        contentHash: entry.contentHash,
        reference,
        ...(entry.origin ? { origin: entry.origin } : {}),
      });
    }
    nextEntries.sort((left, right) => (
      left.localSkillId < right.localSkillId ? -1 : left.localSkillId > right.localSkillId ? 1 : 0
    ));
    await options.validateScope?.();
    await options.validateWorkspace?.();
    const unavailableToPreserve = (options.preserveUnavailableSkills ?? []).filter(reference => (
      initialCloud.skills.some(current => botSkillRefEqual(current, reference))
    ));
    const refs = canonicalizeBotSkillRefs([
      ...nextEntries.map(entry => entry.reference),
      ...unavailableToPreserve,
    ]);
    if (
      base
      && !botSkillRefsEqual(initialCloud.skills, base.skills.map(entry => entry.reference))
    ) {
      await options.validateScope?.();
      this.writeConflictSnapshot(initialCloud, refs);
    }
    let cloud = initialCloud;
    try {
      await options.validateScope?.();
      cloud = await replaceCloudBotSkills(this.cloudOptions, cloud, refs);
    } catch (error) {
      if (!(error instanceof BotSkillsCloudConflictError)) throw error;
      const latest = await pullCloudBotSkills(this.cloudOptions);
      if (!latest) throw error;
      if (
        options.requiredCloudReference
        && !latest.skills.some(item => botSkillRefEqual(item, options.requiredCloudReference!))
      ) {
        throw new Error('The public Skill reference was removed from BotDefinition during finalization.');
      }
      if (!base || !botSkillRefsEqual(latest.skills, base.skills.map(entry => entry.reference))) {
        await options.validateScope?.();
        this.writeConflictSnapshot(latest, refs);
      }
      // The current single-device contract explicitly protects local changes.
      await options.validateScope?.();
      await options.validateWorkspace?.();
      const latestRefs = canonicalizeBotSkillRefs([
        ...nextEntries.map(entry => entry.reference),
        ...unavailableToPreserve.filter(reference => (
          latest.skills.some(current => botSkillRefEqual(current, reference))
        )),
      ]);
      cloud = await replaceCloudBotSkills(this.cloudOptions, latest, latestRefs);
    }
    await options.validateScope?.();
    for (const item of pendingMarkers) {
      writeBotSkillLocalMarker(item.path, item.marker);
    }
    const effectiveCloud = filterUnavailableCloudSkills(cloud, unavailableToPreserve);
    this.acceptCloudDefinition(effectiveCloud);
    this.writeBase(cloud, nextEntries, unavailableToPreserve);
    return {
      botId: this.botId,
      direction: 'local_to_cloud',
      cloudRevision: cloud.revision,
      observedRevision: cloud.revision,
      desiredRevision: cloud.revision,
      appliedRevision: cloud.revision,
      applyStatus: unavailableToPreserve.length > 0 ? 'degraded' : 'applied',
      skills: effectiveCloud.skills,
      ...(unavailableToPreserve.length > 0
        ? {
            degradedSkills: unavailableToPreserve.map(reference => ({
              reference,
              reason: 'package_unavailable' as const,
            })),
          }
        : {}),
    };
  }

  private async waitForPublicPackage(
    reference: BotSkillRef,
    options: FinalizePublicBotSkillOptions,
  ): Promise<BotSkillPackage> {
    const publicationWaitMs = Math.max(0, Math.min(
      Number(options.publicationWaitMs ?? 45_000),
      120_000,
    ));
    const pollDelayMs = Math.max(25, Math.min(Number(options.pollDelayMs ?? 500), 5_000));
    const sleep = options.sleep ?? (delayMs => new Promise(resolve => setTimeout(resolve, delayMs)));
    const deadline = Date.now() + publicationWaitMs;
    let lastError: unknown;
    let firstAttempt = true;
    while (true) {
      await options.validateScope?.();
      const remainingMs = deadline - Date.now();
      if (!firstAttempt && remainingMs <= 0) break;
      firstAttempt = false;
      try {
        const packageValue = await this.privateClient.download(reference, {
          timeoutMs: Math.max(1, Math.min(10_000, remainingMs > 0 ? remainingMs : 1)),
        });
        if (
          packageValue.source !== 'public'
          || packageValue.contentHash !== reference.contentHash
        ) {
          throw new Error('SkillHub returned a package that does not match the public reference.');
        }
        return packageValue;
      } catch (error: any) {
        lastError = error;
        if (Number(error?.status) !== 404) throw error;
        if (Date.now() >= deadline) break;
      }
      await sleep(Math.min(pollDelayMs, Math.max(0, deadline - Date.now())));
    }
    const error = new Error('The public Skill package is not ready yet. Please retry finalization.');
    (error as Error & { code?: string; status?: number; cause?: unknown }).code = 'PUBLIC_SKILL_NOT_READY';
    (error as Error & { code?: string; status?: number; cause?: unknown }).status = 409;
    (error as Error & { code?: string; status?: number; cause?: unknown }).cause = lastError;
    throw error;
  }

  private async restoreCloud(
    cloud: CloudBotSkills,
    options: {
      /**
       * Cloud is authoritative for the Skills its own Definition owns. When
       * set, only the workspace directories Base attributes to this Bot's
       * Definition may be replaced or removed: operator managed Skills, user
       * authored Skills and stray files survive the restore. The activation
       * path needs this because its previous workspace may never have matched
       * Base, so "every Skill on disk" is not the same set as "every Skill
       * Cloud owns".
       */
      preserveLocalOnlyWorkspace?: boolean;
      preserveUnmanaged?: boolean;
      /**
       * A missing Bot-scoped package is a permanent failure for that Skill,
       * but must not prevent an otherwise valid Definition (especially its
       * model) from becoming active. The missing reference is omitted from the
       * local runnable workspace and reported as degraded. Routine sync uses
       * this only with a structured package-not-found error or a previously
       * recorded unavailable reference; other 404s remain fail-closed.
       */
      allowUnavailablePackages?: boolean;
      degradeInvalidPackages?: boolean;
      /** Known permanent package misses are skipped without retrying every routine sync. */
      skipUnavailablePackages?: readonly BotSkillRef[];
      validateScope?: () => Promise<void> | void;
      pendingSnapshot?: {
        reason: 'activation_local_changed'
          | 'activation_without_base'
          | 'activation_cloud_reconcile';
        baseRevision?: number;
      };
    } = {},
  ): Promise<BotSkillSyncResult> {
    try {
      return await this.restoreCloudUnchecked(cloud, options);
    } catch (error) {
      if (error instanceof BotSkillCloudRestoreError) throw error;
      throw new BotSkillCloudRestoreError(
        `Bot Skill cloud workspace restore failed: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }

  private async restoreCloudUnchecked(
    cloud: CloudBotSkills,
    options: {
      /** See restoreCloud: keep workspace entries this Bot's Definition does not own. */
      preserveLocalOnlyWorkspace?: boolean;
      preserveUnmanaged?: boolean;
      allowUnavailablePackages?: boolean;
      degradeInvalidPackages?: boolean;
      /** Known permanent package misses are skipped without retrying every routine sync. */
      skipUnavailablePackages?: readonly BotSkillRef[];
      validateScope?: () => Promise<void> | void;
      pendingSnapshot?: {
        reason: 'activation_local_changed'
          | 'activation_without_base'
          | 'activation_cloud_reconcile';
        baseRevision?: number;
      };
    },
  ): Promise<BotSkillSyncResult> {
    const parent = path.dirname(this.skillsRoot);
    const operationID = `${process.pid}-${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
    const stage = path.join(parent, `.bot-skills-stage-${operationID}`);
    const backup = path.join(parent, `.bot-skills-backup-${operationID}`);
    const packages: BotSkillPackage[] = [];
    const degradedSkills: BotSkillDegradedEntry[] = [];
    const workspaceExists = fs.existsSync(this.skillsRoot);
    const preserveLocalOnlyWorkspace = options.preserveLocalOnlyWorkspace === true;
    const preserveUnmanaged = options.preserveUnmanaged !== false || preserveLocalOnlyWorkspace;
    /*
     * Base is the only durable record of which workspace directories this Bot's
     * Cloud Definition owns. The activation path must not fall back to "every
     * Skill currently on disk is mine to replace": a first migration, a stale
     * Base or an operator-attached server workspace would lose the Skills the
     * owner never declared to Cloud. Without that record nothing is treated as
     * replaceable, so the restore can only add Cloud Skills.
     */
    const previousBase = this.baseStore.read(this.botId);
    const previousManagedRoots = !workspaceExists || !preserveUnmanaged
      ? []
      : preserveLocalOnlyWorkspace
        ? cloudOwnedSkillRoots(this.skillsRoot, previousBase)
        : scanManageableWorkspaceRoots(this.skillsRoot);
    const previousDefinition = this.definitionService.read(this.botId);
    let previousLocalEntries: LocalBotSkillManifestEntry[] = [];
    if (workspaceExists && preserveUnmanaged) {
      try {
        previousLocalEntries = scanBotSkillWorkspace(this.skillsRoot);
      } catch {
        // A malformed or oversized local entry cannot be used to identify a
        // degraded package. Keep the existing fail-closed validation path
        // below; only verified marker matches are eligible for exclusion.
      }
    }
    const degradedLocalRoots: string[] = [];
    let entries: BotSkillSyncBaseEntry[] = [];
    let effectiveCloud = cloud;
    let localPendingEvidence: BotSkillSyncResult['localPendingEvidence'];
    let backedUp = false;
    let activatedStage = false;
    fs.mkdirSync(stage, { recursive: true });
    try {
      this.writeRestoreJournal({ stage, backup, phase: 'prepared' });
      const previousInstallNames = new Map(
        (previousBase?.skills ?? []).map(entry => [
          referenceKey(entry.reference),
          entry.installName,
        ]),
      );
      for (const reference of cloud.skills) {
        await options.validateScope?.();
        if (options.skipUnavailablePackages?.some(item => botSkillRefEqual(item, reference))) {
          degradedSkills.push({ reference, reason: 'package_unavailable' });
          const localEntry = previousLocalEntries.find(entry => (
            entry.reference && botSkillRefEqual(entry.reference, reference)
          ));
          if (localEntry) degradedLocalRoots.push(path.resolve(localEntry.path));
          continue;
        }
        /*
         * Cloud is authoritative for these references. When the public entry
         * was withdrawn after the Definition pinned it, the Bot-scoped store
         * copy is still content-hash verified against the Definition, so the
         * restore installs it without public signature metadata rather than
         * blocking every future Definition revision.
         */
        let packageValue: BotSkillPackage;
        try {
          packageValue = await this.privateClient.download(reference, {
            allowMissingPublicMetadata: true,
          });
        } catch (error) {
          if (!options.allowUnavailablePackages || !isUnavailableSkillPackageError(error)) {
            throw error;
          }
          degradedSkills.push({ reference, reason: 'package_unavailable' });
          const localEntry = previousLocalEntries.find(entry => (
            entry.reference && botSkillRefEqual(entry.reference, reference)
          ));
          if (localEntry) degradedLocalRoots.push(path.resolve(localEntry.path));
          Logger.warning(
            `Bot Skill ${reference.skillId}@${reference.version} 的 Bot-scoped package 不可用；`
            + '已从本地可运行工作区隔离，继续应用其他 Skill 和模型配置。',
          );
          continue;
        }
        if (packageValue.publicMetadataUnavailable) {
          Logger.warning(
            `Bot Skill ${reference.skillId}@${reference.version} 的公开条目已撤下；`
            + '已按 BotDefinition 的 contentHash 校验安装该 Bot 的私有副本（无公开签名元数据）；'
            + '该 Skill 的脚本入口将不被信任执行。',
          );
        }
        const materializedPath = await this.privateClient.materialize(
          packageValue,
          stage,
          previousInstallNames.get(referenceKey(reference)),
        );
        if (options.degradeInvalidPackages) {
          let materializedEntry: LocalBotSkillManifestEntry | undefined;
          try {
            materializedEntry = scanLocalBotSkill(materializedPath, stage);
          } catch {
            // The cloud package hash has already been verified by the client.
            // If this runtime cannot safely represent its contents as a Skill,
            // isolate it instead of letting it block an unrelated model update.
          }
          if (!materializedEntry || materializedEntry.contentHash !== packageValue.contentHash) {
            fs.rmSync(materializedPath, { recursive: true, force: true });
            degradedSkills.push({ reference, reason: 'package_invalid' });
            const previous = previousLocalEntries.find(entry => (
              entry.reference && botSkillRefEqual(entry.reference, reference)
            ));
            const previousBaseEntry = previousBase?.skills.find(entry => (
              botSkillRefEqual(entry.reference, reference)
            ));
            const previousRoot = previous?.path
              ?? (previousBaseEntry ? path.join(this.skillsRoot, previousBaseEntry.installName) : undefined);
            if (previousRoot) degradedLocalRoots.push(path.resolve(previousRoot));
            Logger.warning(
              `Bot Skill ${reference.skillId}@${reference.version} passed cloud package integrity checks `
              + 'but cannot be represented by the current Skill runtime; it has been isolated.',
            );
            continue;
          }
        }
        packages.push(packageValue);
      }
      effectiveCloud = degradedSkills.length === 0
        ? cloud
        : {
            ...cloud,
            skills: cloud.skills.filter(reference => (
              !degradedSkills.some(item => botSkillRefEqual(item.reference, reference))
            )),
            ...(cloud.definition
              ? {
                  definition: {
                    ...cloud.definition,
                    skills: cloud.definition.skills?.filter(reference => (
                      !degradedSkills.some(item => botSkillRefEqual(item.reference, reference))
                    )),
                  },
                }
              : {}),
          };
      const stagedLocal = scanBotSkillWorkspace(stage);
      const packageByLocalID = new Map(packages.map(item => [item.localSkillId, item]));
      entries = stagedLocal.map(entry => {
        const packageValue = packageByLocalID.get(entry.localSkillId);
        if (!packageValue || packageValue.contentHash !== entry.contentHash || !entry.reference) {
          throw new Error(describeRestoredSkillMismatch(entry, packageValue));
        }
        return {
          localSkillId: entry.localSkillId,
          name: entry.name,
          installName: entry.installName,
          contentHash: entry.contentHash,
          reference: entry.reference,
          ...(entry.origin ? { origin: entry.origin } : {}),
        };
      });
      const restoredRefs = canonicalizeBotSkillRefs(entries.map(entry => entry.reference));
      if (!botSkillRefsEqual(restoredRefs, effectiveCloud.skills)) {
        throw new Error('Restored Bot Skill workspace does not match its cloud Definition.');
      }
      if (workspaceExists && preserveUnmanaged) {
        copyUnmanagedWorkspaceContent(
          this.skillsRoot,
          stage,
          previousManagedRoots,
          stagedLocal.map(entry => path.resolve(entry.path)),
          {
            skipConflicts: preserveLocalOnlyWorkspace,
            skipRoots: degradedLocalRoots,
          },
        );
        entries = verifiedRestoredEntries(stagedLocal, packages, effectiveCloud.skills);
      }

      if (fs.existsSync(this.skillsRoot)) {
        await options.validateScope?.();
        const pendingSnapshot = options.pendingSnapshot ?? (
          degradedSkills.length > 0
            ? {
                reason: 'activation_cloud_reconcile' as const,
                cloudRevision: cloud.revision,
              }
            : undefined
        );
        // Keep the active path available while snapshot I/O yields. The caller
        // holds the workspace lock; scope is checked again before promotion.
        if (pendingSnapshot && hasWorkspaceEntries(this.skillsRoot)) {
          const snapshot = await snapshotPendingBotSkillWorkspace({
            runtimeRoot: this.runtimeRoot,
            botId: this.botId,
            sourcePath: this.skillsRoot,
            recordedSourcePath: this.skillsRoot,
            ...pendingSnapshot,
            cloudRevision: cloud.revision,
          });
          localPendingEvidence = {
            path: snapshot.path,
            fingerprint: snapshot.fingerprint,
            fileCount: snapshot.fileCount,
            ...(snapshot.linkCount ? { linkCount: snapshot.linkCount } : {}),
          };
          if (snapshot.linkCount) {
            Logger.warning(
              `Bot Skill restore preserved ${snapshot.linkCount} symbolic link(s) as inert recovery metadata at ${snapshot.path}; `
              + 'link targets were not read, and links were excluded from the restored workspace.',
            );
          }
        }
        await options.validateScope?.();
        this.writeRestoreJournal({ stage, backup, phase: 'backup_pending' });
        renameBotSkillWorkspaceSync(this.skillsRoot, backup);
        backedUp = true;
      }
      this.writeRestoreJournal({ stage, backup, phase: 'backed_up' });
      this.writeRestoreJournal({ stage, backup, phase: 'activation_pending' });
      renameBotSkillWorkspaceSync(stage, this.skillsRoot);
      activatedStage = true;
      this.writeRestoreJournal({ stage, backup, phase: 'activated' });
      this.acceptCloudDefinition(effectiveCloud);
      this.writeBase(
        cloud,
        entries,
        degradedSkills.map(item => item.reference),
      );
      try {
        this.writeRestoreJournal({ stage, backup, phase: 'committed' });
      } catch {
        // `activated` recovery is deliberately roll-forward, so a failed
        // journal phase update cannot make a committed workspace unsafe.
      }
      if (backedUp) {
        try {
          fs.rmSync(backup, { recursive: true, force: true });
        } catch {
          // A stale backup is safe to remove on a later maintenance pass.
        }
      }
      try {
        fs.rmSync(restoreJournalPath(this.runtimeRoot, this.botId), { force: true });
      } catch {
        // A committed journal is safe for the next startup to clean up.
      }
    } catch (error) {
      if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
      if (activatedStage && fs.existsSync(this.skillsRoot)) {
        fs.rmSync(this.skillsRoot, { recursive: true, force: true });
      }
      if (backedUp && fs.existsSync(backup) && !fs.existsSync(this.skillsRoot)) {
        renameBotSkillWorkspaceSync(backup, this.skillsRoot);
      }
      if (activatedStage) {
        try {
          if (previousDefinition) this.definitionService.acceptCanonical(previousDefinition);
        } catch {
          // Preserve the original restore error; the next startup will reconcile
          // Definition from the workspace/Base pair again.
        }
      }
      fs.rmSync(restoreJournalPath(this.runtimeRoot, this.botId), { force: true });
      throw error;
    }
    return {
      botId: this.botId,
      direction: 'cloud_to_local',
      cloudRevision: cloud.revision,
      observedRevision: cloud.revision,
      desiredRevision: cloud.revision,
      appliedRevision: cloud.revision,
      applyStatus: degradedSkills.length > 0 ? 'degraded' : 'applied',
      skills: effectiveCloud.skills,
      ...(degradedSkills.length > 0 ? { degradedSkills } : {}),
      ...(localPendingEvidence ? { localPendingEvidence } : {}),
    };
  }

  private writeRestoreJournal(
    value: Pick<BotSkillRestoreJournal, 'stage' | 'backup' | 'phase'>,
  ): void {
    const filePath = restoreJournalPath(this.runtimeRoot, this.botId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const journal: BotSkillRestoreJournal = {
      schema: 'xiaoba.bot-skill-restore-journal.v1',
      botId: this.botId,
      skillsRoot: this.skillsRoot,
      ...value,
    };
    const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(journal, null, 2)}\n`, 'utf8');
    fs.renameSync(temporary, filePath);
  }

  private writeBase(
    cloud: CloudBotSkills,
    entries: BotSkillSyncBaseEntry[],
    unavailableSkills: readonly BotSkillRef[] = [],
  ): void {
    this.baseStore.write({
      schema: 'xiaoba.bot-skill-sync-base.v2',
      botId: this.botId,
      definitionRevision: cloud.revision,
      skills: entries,
      ...(unavailableSkills.length ? { unavailableSkills: [...unavailableSkills] } : {}),
      updatedAt: new Date().toISOString(),
    });
  }

  private writeConflictSnapshot(cloud: CloudBotSkills, localSkills: BotSkillRef[]): void {
    const root = path.join(this.runtimeRoot, 'data', 'bot-skills', 'conflicts', this.botId);
    fs.mkdirSync(root, { recursive: true });
    const observedAt = new Date().toISOString();
    const filePath = path.join(
      root,
      `${observedAt.replace(/[:.]/g, '-')}-${crypto.randomBytes(4).toString('hex')}.json`,
    );
    const temporary = `${filePath}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify({
      schema: 'xiaoba.bot-skill-conflict-snapshot.v1',
      botId: this.botId,
      observedAt,
      cloud: {
        revision: cloud.revision,
        skills: cloud.skills,
      },
      local: { skills: localSkills },
      resolution: 'local_wins_first_phase',
    }, null, 2)}\n`, 'utf8');
    fs.renameSync(temporary, filePath);
  }

  private acceptCloudDefinition(cloud: CloudBotSkills): void {
    if (!cloud.definition) {
      throw new Error('CatsCo cloud returned skills without a canonical BotDefinition.');
    }
    if (this.definitionService.read(this.botId)) {
      this.definitionService.updateSkills(this.botId, cloud.skills);
      return;
    }
    if (cloud.definition.model.kind === 'local') {
      throw new Error('CatsCo cloud local handoff requires an existing runnable local BotDefinition.');
    }
    this.definitionService.acceptCanonical(cloud.definition as BotDefinition);
  }
}

function publishedSkillMarkdown(
  local: LocalBotSkillManifestEntry,
  packageValue: BotSkillPackage,
): string {
  const publishedSkillFile = packageValue.files.find(file => file.path === 'SKILL.md');
  const localSkillFile = local.files.find(file => file.path === 'SKILL.md');
  if (!publishedSkillFile || !localSkillFile) {
    throw new Error('The public or local Skill package is missing SKILL.md.');
  }
  const publishedMarkdown = Buffer.from(publishedSkillFile.contentBase64, 'base64').toString('utf8');
  const metadata = matter(publishedMarkdown).data;
  const author = String(metadata?.skillhub_author || '').trim();
  const version = String(metadata?.skillhub_version || '').trim();
  const uploadedAt = String(metadata?.skillhub_uploaded_at || '').trim();
  if (!author || !version || !uploadedAt) {
    throw new Error('The public Skill package is missing SkillHub publication metadata.');
  }

  const localMarkdown = Buffer.from(localSkillFile.contentBase64, 'base64').toString('utf8');
  const nextMarkdown = applySkillHubLocalMetadata(localMarkdown, {
    author,
    version,
    uploadedAt,
  });
  const nextBytes = Buffer.from(nextMarkdown.replace(/\r\n/g, '\n'), 'utf8');
  const candidateFiles: BotSkillPackageFile[] = local.files.map(file => {
    if (file.path !== 'SKILL.md') return file;
    return {
      path: file.path,
      size: nextBytes.length,
      sha256: crypto.createHash('sha256').update(nextBytes).digest('hex'),
      contentBase64: nextBytes.toString('base64'),
    };
  });
  const expected = [...packageValue.files].sort(comparePackageFiles);
  const candidate = [...candidateFiles].sort(comparePackageFiles);
  if (
    candidate.length !== expected.length
    || candidate.some((file, index) => (
      file.path !== expected[index]?.path
      || file.size !== expected[index]?.size
      || file.sha256 !== expected[index]?.sha256
    ))
    || computeBotSkillPackageHash(candidate) !== packageValue.contentHash
  ) {
    throw new Error('The selected local Skill changed after it was shared.');
  }
  return nextBytes.toString('utf8');
}

function botSkillRefEqual(left: BotSkillRef, right: BotSkillRef): boolean {
  return left.source === right.source
    && left.skillId === right.skillId
    && left.version === right.version
    && left.contentHash === right.contentHash;
}

function isPrivateSkillReference(skillId: string): boolean {
  const value = String(skillId || '');
  return value.startsWith('priv_') || value.startsWith('private/');
}

function hasWorkspaceEntries(workspaceRoot: string): boolean {
  try {
    return fs.readdirSync(workspaceRoot).length > 0;
  } catch {
    // If the workspace cannot be inspected, keep the conservative
    // data-preserving behavior and treat it as containing evidence.
    return true;
  }
}

function comparePackageFiles(left: BotSkillPackageFile, right: BotSkillPackageFile): number {
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

function localMatchesBase(
  local: LocalBotSkillManifestEntry[],
  base: BotSkillSyncBase,
): boolean {
  if (local.length !== base.skills.length) return false;
  const baseByID = new Map(base.skills.map(entry => [entry.localSkillId, entry]));
  return local.every(entry => {
    const previous = baseByID.get(entry.localSkillId);
    return Boolean(
      previous
      && previous.contentHash === entry.contentHash
      && previous.name === entry.name
      && previous.installName === entry.installName
    );
  });
}

function finalizeJournalDirectory(runtimeRoot: string, botId: string): string {
  return path.join(
    path.resolve(runtimeRoot),
    'data',
    'bot-skills',
    'finalize-journal',
    String(botId).trim(),
  );
}

function finalizeJournalPath(runtimeRoot: string, botId: string, localSkillId: string): string {
  return path.join(
    finalizeJournalDirectory(runtimeRoot, botId),
    `${String(localSkillId).trim()}.json`,
  );
}

function readFinalizeJournal(
  filePath: string,
  runtimeRoot: string,
  botId: string,
  skillsRoot: string,
): BotSkillFinalizeJournal {
  let value: BotSkillFinalizeJournal;
  try {
    value = JSON.parse(fs.readFileSync(filePath, 'utf8')) as BotSkillFinalizeJournal;
  } catch {
    throw new Error('Bot Skill finalize journal cannot be read safely');
  }
  const expectedRoot = path.resolve(skillsRoot);
  const skillPath = path.resolve(String(value.skillPath || ''));
  const relativeSkillPath = path.relative(expectedRoot, skillPath);
  let previousMarker: any;
  try {
    previousMarker = JSON.parse(String(value.previousMarker || ''));
  } catch {
    throw new Error('Bot Skill finalize journal contains an invalid previous marker');
  }
  if (
    value.schema !== 'xiaoba.bot-skill-finalize-journal.v1'
    || value.botId !== String(botId).trim()
    || path.resolve(value.skillsRoot || '') !== expectedRoot
    || !/^[A-Za-z0-9._:-]{1,160}$/.test(String(value.localSkillId || ''))
    || String(value.skillName || '').trim().length === 0
    || String(value.skillName || '').length > 256
    || relativeSkillPath === ''
    || relativeSkillPath.startsWith(`..${path.sep}`)
    || relativeSkillPath === '..'
    || path.isAbsolute(relativeSkillPath)
    || !/^[a-f0-9]{64}$/.test(String(value.previousContentHash || ''))
    || !/^[a-f0-9]{64}$/.test(String(value.nextContentHash || ''))
    || !validFinalizeReference(value.reference)
    || (value.preserveLocalSource !== undefined && value.preserveLocalSource !== true)
    || typeof value.previousSkill !== 'string'
    || value.previousSkill.length > MAX_BOT_SKILL_FILE_BYTES
    || typeof value.nextSkill !== 'string'
    || value.nextSkill.length > MAX_BOT_SKILL_FILE_BYTES
    || typeof value.previousMarker !== 'string'
    || value.previousMarker.length > 64 * 1024
    || previousMarker?.schema !== 'xiaoba.bot-skill-local.v1'
    || previousMarker?.localSkillId !== value.localSkillId
    || path.resolve(filePath) !== finalizeJournalPath(runtimeRoot, botId, value.localSkillId)
  ) {
    throw new Error('Bot Skill finalize journal is invalid');
  }
  return {
    ...value,
    skillsRoot: expectedRoot,
    skillPath,
  };
}

function validFinalizeReference(reference: BotSkillRef | undefined): reference is BotSkillRef {
  return Boolean(
    reference
    && reference.source === 'skillhub'
    && String(reference.skillId || '').length > 0
    && String(reference.skillId || '').length <= 256
    && !isPrivateSkillReference(reference.skillId)
    && String(reference.version || '').length > 0
    && String(reference.version || '').length <= 128
    && /^[a-f0-9]{64}$/.test(String(reference.contentHash || '')),
  );
}

function writeTextFileAtomically(filePath: string, content: string): void {
  const temporary = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporary, content, 'utf8');
    fs.renameSync(temporary, filePath);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function restoreJournalPath(runtimeRoot: string, botId: string): string {
  return path.join(
    path.resolve(runtimeRoot),
    'data',
    'bot-skills',
    'restore-journal',
    `${String(botId).trim()}.json`,
  );
}

function readRestoreJournal(
  journalPath: string,
  runtimeRoot: string,
  botId: string,
  skillsRoot: string,
): BotSkillRestoreJournal {
  let value: BotSkillRestoreJournal;
  try {
    value = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as BotSkillRestoreJournal;
  } catch {
    throw new Error('Bot Skill restore journal cannot be read safely');
  }
  const expectedRoot = path.resolve(skillsRoot);
  const parent = path.dirname(expectedRoot);
  const stage = path.resolve(String(value.stage || ''));
  const backup = path.resolve(String(value.backup || ''));
  if (
    value.schema !== 'xiaoba.bot-skill-restore-journal.v1'
    || value.botId !== String(botId).trim()
    || path.resolve(value.skillsRoot || '') !== expectedRoot
    || path.dirname(stage) !== parent
    || path.dirname(backup) !== parent
    || !path.basename(stage).startsWith('.bot-skills-stage-')
    || !path.basename(backup).startsWith('.bot-skills-backup-')
    || ![
      'prepared',
      'backup_pending',
      'backed_up',
      'activation_pending',
      'activated',
      'committed',
    ].includes(value.phase)
    || !restoreJournalPath(runtimeRoot, botId).startsWith(path.resolve(runtimeRoot))
  ) {
    throw new Error('Bot Skill restore journal is invalid');
  }
  return { ...value, skillsRoot: expectedRoot, stage, backup };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isUnavailableSkillPackageError(error: unknown): boolean {
  const value = error as { status?: unknown; code?: unknown } | undefined;
  return Number(value?.status) === 404 && [
    'version.not_found',
    'package.not_found',
    'skill_package.not_found',
    'bot_skill_package.not_found',
  ].includes(String(value?.code || '').trim().toLowerCase());
}

function filterUnavailableCloudSkills(
  cloud: CloudBotSkills,
  unavailableSkills: readonly BotSkillRef[],
): CloudBotSkills {
  if (unavailableSkills.length === 0) return cloud;
  const isUnavailable = (reference: BotSkillRef) => unavailableSkills.some(item => (
    botSkillRefEqual(item, reference)
  ));
  return {
    ...cloud,
    skills: cloud.skills.filter(reference => !isUnavailable(reference)),
    ...(cloud.definition
      ? {
          definition: {
            ...cloud.definition,
            skills: cloud.definition.skills?.filter(reference => !isUnavailable(reference)),
          },
        }
      : {}),
  };
}

function referenceKey(reference: BotSkillRef): string {
  return `${reference.skillId}\0${reference.version}`;
}

/**
 * Scans the workspace for the restore fallback, tolerating Skills the package
 * validator rejects. An unreadable entry cannot be attributed to Cloud, so it is
 * copied through the restore instead of being dropped, and one oversized Skill
 * can no longer fail the whole restore. It is reported so the operator sees it.
 *
 * Rejected entries also stay out of the managed set, which is the fail-safe
 * direction here: copyUnmanagedWorkspaceContent then refuses to let a rejected
 * Cloud-owned install path overwrite the Skill restored from Cloud (a loud
 * conflict, never a silent deletion). Routine sync has no such second chance,
 * which is why readSyncableLocalManifest keeps failing for Cloud-owned entries.
 */
function scanManageableWorkspaceRoots(skillsRoot: string): string[] {
  const rejected: BotSkillWorkspaceValidationFailure[] = [];
  const roots = scanBotSkillWorkspace(skillsRoot, {
    onValidationFailure: failure => rejected.push(failure),
  }).map(entry => path.resolve(entry.path));
  assertOnlyPackageLimitsSkipped(rejected);
  reportSkippedLocalSkills(rejected);
  return roots;
}

/**
 * Skipping is only ever allowed for the packaged size limits. A Skill whose
 * frontmatter, paths or contents are broken must keep failing the caller with
 * the original validation error.
 */
function assertOnlyPackageLimitsSkipped(
  rejected: BotSkillWorkspaceValidationFailure[],
): void {
  const blocking = rejected.find(failure => failure.error.kind !== 'package-limit');
  if (blocking) throw blocking.error;
}

function reportSkippedLocalSkills(skipped: BotSkillWorkspaceValidationFailure[]): void {
  if (skipped.length === 0) return;
  Logger.warning(
    `Skipped ${skipped.length} local Skill${skipped.length === 1 ? '' : 's'} that cannot be `
    + 'packaged for synchronization; they stay on disk and are not uploaded: '
    + `${skipped.slice(0, 5).map(entry => entry.installName).join(', ')}`
    + `${skipped.length > 5 ? ', ...' : ''}`,
  );
}

/**
 * Resolves the workspace directories Base attributes to this Bot's Cloud
 * Definition. Only those paths may be replaced or removed by a Cloud restore:
 * every other entry on disk belongs to the operator or the user.
 */
function cloudOwnedSkillRoots(
  skillsRoot: string,
  base: BotSkillSyncBase | undefined,
): string[] {
  const root = path.resolve(skillsRoot);
  const owned = new Set<string>();
  for (const entry of base?.skills ?? []) {
    const installName = String(entry.installName || '').trim();
    if (!installName || !isPortablePackagePath(installName)) continue;
    const resolved = path.resolve(root, installName);
    if (!isContainedPath(root, resolved)) continue;
    owned.add(resolved);
  }
  return [...owned];
}

function isContainedPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function copyUnmanagedWorkspaceContent(
  sourceRoot: string,
  targetRoot: string,
  managedRoots: string[],
  targetManagedRoots: string[],
  options: { skipConflicts?: boolean; skipRoots?: readonly string[] } = {},
): void {
  const displaced: string[] = [];
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const source = path.join(current, entry.name);
      const resolvedSource = path.resolve(source);
      if (options.skipRoots?.some(root => (
        resolvedSource === root || resolvedSource.startsWith(`${root}${path.sep}`)
      ))) continue;
      if (managedRoots.includes(resolvedSource)) continue;
      const relative = path.relative(sourceRoot, source);
      const target = path.join(targetRoot, relative);
      if (targetManagedRoots.some(managed => (
        target === managed || target.startsWith(`${managed}${path.sep}`)
      ))) {
        if (!options.skipConflicts) {
          throw new Error(`Unmanaged workspace content conflicts with a restored Skill: ${relative}`);
        }
        // Cloud owns this install path, so the restored Skill wins. The
        // displaced entry stays recoverable in the snapshot the activation
        // path takes before it replaces the workspace.
        displaced.push(relative.replace(/\\/g, '/'));
        continue;
      }
      if (entry.isDirectory()) {
        fs.mkdirSync(target, { recursive: true });
        visit(source);
      } else if (entry.isFile() && !fs.existsSync(target)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      }
    }
  };
  visit(sourceRoot);
  if (displaced.length > 0) {
    Logger.warning(
      `Skill workspace restore preferred the Cloud Skill for ${displaced.length} local `
      + `entr${displaced.length === 1 ? 'y' : 'ies'} sharing its install path: `
      + `${displaced.slice(0, 5).join(', ')}${displaced.length > 5 ? ', ...' : ''}`,
    );
  }
}

/**
 * Re-reads every Cloud package that was materialized into the stage after the
 * workspace entries Cloud does not own were copied in. The copy only ever adds
 * paths - it never overwrites a restored Skill - so this pass proves that each
 * restored Skill is still intact and returns the Base entries for those Skills
 * alone. Preserved local-only entries stay out of Base because this restore must
 * not claim Cloud owns them - not because they are exempt from synchronization.
 * They stay ordinary local Skills, so the next routine sync() may still publish
 * them, and Base only records them once that publish actually happened.
 */
/**
 * A bare Skill name cannot be acted on: the mismatch is either the Cloud
 * package disagreeing with its own bytes or this runtime hashing a different
 * file set. Name the reason and the first differing files so the operator can
 * tell which side to repair.
 */
function describeRestoredSkillMismatch(
  entry: LocalBotSkillManifestEntry,
  packageValue: BotSkillPackage | undefined,
): string {
  const reference = entry.reference
    ? `${entry.reference.skillId}@${entry.reference.version}`
    : 'none';
  const reason = !packageValue
    ? 'no Cloud package matched the restored workspace entry'
    : !entry.reference
      ? 'the Cloud reference was not retained for the restored files'
      : 'the Cloud content hash does not describe the restored files';
  const differing: string[] = [];
  if (packageValue) {
    const localHashes = new Map(entry.files.map(file => [file.path, file.sha256]));
    for (const file of packageValue.files) {
      const localHash = localHashes.get(file.path);
      if (localHash === undefined) differing.push(`missing:${file.path}`);
      else if (localHash !== file.sha256) differing.push(`differs:${file.path}`);
    }
    const cloudPaths = new Set(packageValue.files.map(file => file.path));
    for (const path of localHashes.keys()) {
      if (!cloudPaths.has(path)) differing.push(`unexpected:${path}`);
    }
  }
  return [
    `Restored Bot Skill failed verification: ${entry.name}`,
    `(localSkillId=${entry.localSkillId}, reference=${reference}, `
      + `contentHash=${entry.contentHash}, package=${packageValue?.contentHash ?? 'none'}):`,
    `${reason}.`,
    differing.length ? `Differing files: ${differing.slice(0, 8).join(', ')}.` : '',
  ].filter(Boolean).join(' ');
}

function verifiedRestoredEntries(
  stagedSkills: readonly LocalBotSkillManifestEntry[],
  packages: BotSkillPackage[],
  expectedRefs: BotSkillRef[],
): BotSkillSyncBaseEntry[] {
  const packageByLocalID = new Map(packages.map(item => [item.localSkillId, item]));
  const entries = stagedSkills.map(staged => {
    const packageValue = packageByLocalID.get(staged.localSkillId);
    if (!packageValue) {
      throw new Error(`Restored Bot Skill has no Cloud package: ${staged.name}`);
    }
    const current = scanLocalBotSkill(staged.path);
    if (current.contentHash !== packageValue.contentHash || !current.reference) {
      throw new Error(`Restored Bot Skill failed post-copy verification: ${staged.name}`);
    }
    return {
      localSkillId: current.localSkillId,
      name: current.name,
      installName: staged.installName,
      contentHash: current.contentHash,
      reference: current.reference,
      ...(current.origin ? { origin: current.origin } : {}),
    };
  });
  const restoredRefs = canonicalizeBotSkillRefs(entries.map(entry => entry.reference));
  if (!botSkillRefsEqual(restoredRefs, expectedRefs)) {
    throw new Error('Restored Bot Skill workspace changed after unmanaged content was copied.');
  }
  return entries;
}
