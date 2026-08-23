import type {
  AppSnapshot,
  ConnectionState,
  Handshake,
  SelectiveSyncMode,
  SelectiveSyncStatus,
  SharedLink,
  StorageProvider,
  SyncMode,
  SyncEvent,
  SyncIssue,
} from "./api/contracts";
import type { DaemonApi, WritableProperty } from "./api/daemon";
import {
  canonicalSelectionPaths,
  createFolderNode,
  replaceNode,
  selectionIsInherited,
  selectionState,
  setPathSync,
  type FolderTreeNode,
} from "./features/selective-sync";
import {
  deriveActiveSync,
  isCompletedSyncEvent,
  latestCompletedSyncTime,
} from "./features/activity";
import { EventCursorTracker } from "./features/daemon-session";
import { canRetryConfiguredRoot, retryConfiguredRoot } from "./features/recovery";
import {
  actionItemName,
  dropboxAccountRole,
  dropboxViewUrl,
  FileActionRootCoordinator,
  linkText,
  stopSyncPlan,
  usableDirectLink,
  type FileActionItem,
  type FileActionRequest,
} from "./features/file-actions";
import {
  DEFAULT_TRAY_ICON_THEME,
  parseTrayIconTheme,
  readTrayIconTheme,
  writeTrayIconTheme,
  type TrayIconTheme,
} from "./features/tray-theme";
import {
  DEFAULT_REMOTE_VAULT_PATH,
  linkProviderAccount,
  looksLikeOfficialDropboxFolder,
  openProviderAuth,
  providerLabel,
  providerUsesAuthCode,
  validRemoteVaultPath,
  validateVaultPassword,
  type RemoteProtection,
  type VaultSetupMode,
} from "./features/setup";
import {
  appVersion,
  autostartEnabled,
  checkAppUpdate,
  chooseFolder,
  copyText,
  installAppUpdate,
  listenForFileActions,
  listenForTrayActions,
  listenForDaemonExit,
  notificationPermission,
  notify,
  openExternalUrl,
  requestNotificationPermission,
  revealPath,
  registerFileActionRoot,
  setAutostart,
  setTrayIconTheme,
  shareText,
  showMainWindow,
  unregisterFileActionRoot,
  type UpdateInfo,
} from "./platform";
import { h, type Child } from "./ui/dom";
import { icon, type IconName } from "./ui/icons";
import { basename, formatBytes, formatRate, formatRelativeTime, usagePercent } from "./utils/format";

type Screen = "activity" | "issues" | "selective" | "settings";
type DialogMode = "unlink" | "relink" | null;
type ToastTone = "info" | "success" | "error";
type ProtectionMode = RemoteProtection["mode"];

interface Toast {
  message: string;
  tone: ToastTone;
}

interface UpdateState {
  checking: boolean;
  available: UpdateInfo | null;
  progress: number | null;
  message: string | null;
}

interface SelectiveSyncDraft {
  mode: SelectiveSyncMode;
  paths: string[];
}

interface LinkResolution {
  item: FileActionItem;
  link: SharedLink | null;
}

type FileActionDialog =
  | {
      kind: "links";
      intent: "share" | "copy";
      request: FileActionRequest;
      resolutions: LinkResolution[];
      loading: boolean;
      error: string;
    }
  | {
      kind: "stop";
      request: FileActionRequest;
      error: string;
    };

export class MaestralApp {
  private readonly root: HTMLElement;
  private readonly api: DaemonApi;
  private connection: ConnectionState = "connecting";
  private connectionError = "";
  private snapshot: AppSnapshot | null = null;
  private handshakeInfo: Handshake | null = null;
  private screen: Screen = "activity";
  private busyAction: string | null = null;
  private toast: Toast | null = null;
  private toastTimer: number | null = null;
  private pollGeneration = 0;
  private reconnectTimer: number | null = null;
  private readonly eventCursor = new EventCursorTracker();
  private knownIssues: Set<string> | null = null;
  private folders: FolderTreeNode[] = [];
  private foldersLoading = false;
  private folderError = "";
  private selectiveSyncDraft: SelectiveSyncDraft | null = null;
  private authCode = "";
  private authOpened = false;
  private selectedProvider: StorageProvider = "dropbox";
  private providerSelectionDirty = false;
  private selectedProtection: ProtectionMode = "standard";
  private protectionSelectionDirty = false;
  private remoteVaultPath = DEFAULT_REMOTE_VAULT_PATH;
  private vaultPathError = "";
  private vaultSetupMode: VaultSetupMode = "create";
  private vaultPassword = "";
  private vaultPasswordConfirmation = "";
  private vaultPasswordError = "";
  private allowPlaintextKeyring = false;
  private selectedLocalPath = "";
  private selectedSyncMode: SyncMode = "mirror";
  private localPathError = "";
  private confirmedSeparateFolder = false;
  private autostart = false;
  private trayIconTheme: TrayIconTheme;
  private notificationsGranted = false;
  private appVersion = "";
  private dialogMode: DialogMode = null;
  private dialogReturnFocus: Exclude<DialogMode, null> | null = null;
  private fileActionDialog: FileActionDialog | null = null;
  private readonly fileActionQueue: FileActionRequest[] = [];
  private readonly seenFileActionIds = new Set<string>();
  private processingFileAction = false;
  private selectiveActionItems: FileActionItem[] = [];
  private readonly fileActionRoots = new FileActionRootCoordinator(
    registerFileActionRoot,
    unregisterFileActionRoot,
  );
  private update: UpdateState = {
    checking: false,
    available: null,
    progress: null,
    message: null,
  };

  public constructor(root: HTMLElement, api: DaemonApi) {
    this.root = root;
    this.api = api;
    try {
      this.trayIconTheme = readTrayIconTheme(window.localStorage);
    } catch {
      this.trayIconTheme = DEFAULT_TRAY_ICON_THEME;
    }
  }

  public async start(): Promise<void> {
    this.render();
    void this.loadPlatformState();
    const fileActionError = (error: unknown) => {
      void showMainWindow();
      this.showToast(`File-manager action failed: ${errorMessage(error)}`, "error");
    };
    void listenForFileActions(
      (request) => this.enqueueFileAction(request),
      fileActionError,
    ).catch(fileActionError);
    void listenForTrayActions((action) => void this.handleTrayAction(action));
    void listenForDaemonExit((event) => {
      if (event.config_name !== this.api.configName) return;
      const code = event.code === null ? "without an exit code" : `with exit code ${event.code}`;
      this.setDisconnected(new Error(`The Maestral daemon exited ${code}`), true, 250);
    });
    await this.connect();
  }

  private async loadPlatformState(): Promise<void> {
    void setTrayIconTheme(this.trayIconTheme).catch(() => undefined);
    const [autostart, granted, version] = await Promise.all([
      autostartEnabled().catch(() => false),
      notificationPermission().catch(() => false),
      appVersion().catch(() => ""),
    ]);
    this.autostart = autostart;
    this.notificationsGranted = granted;
    this.appVersion = version;
    this.render();
  }

  private async connect(): Promise<void> {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connection = "connecting";
    this.connectionError = "";
    this.pollGeneration += 1;
    const generation = this.pollGeneration;
    this.render();

    try {
      await this.api.ensureRunning();
      this.handshakeInfo = await this.retryHandshake(generation);
      this.snapshot = await this.api.snapshot();
      this.selectedProvider = this.snapshot.provider;
      this.selectedSyncMode = this.snapshot.sync_mode;
      this.providerSelectionDirty = false;
      this.selectedProtection = this.snapshot.encryption_enabled ? "cryptomator" : "standard";
      this.protectionSelectionDirty = false;
      this.remoteVaultPath =
        this.snapshot.encryption_vault_path || DEFAULT_REMOTE_VAULT_PATH;
      this.selectiveSyncDraft = null;
      this.knownIssues = new Set(allIssues(this.snapshot).map(issueIdentity));
      this.connection = "connected";
      this.selectedLocalPath ||= this.snapshot.dropbox_path;
      this.render();
      void this.syncFileActionRoot().catch((error) => {
        this.showToast(`File-manager actions are unavailable: ${errorMessage(error)}`, "error");
      });
      void this.syncTray();
      if (
        this.snapshot.setup_phase === "selective_sync" &&
        this.snapshot.sync_mode === "mirror"
      ) {
        void this.loadRootFolders();
      }
      void this.pollStatus(generation);
      void this.pollEvents(generation);
      void this.drainFileActions();
    } catch (error) {
      this.setDisconnected(error);
    }
  }

  private async retryHandshake(generation: number): Promise<Handshake> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 20 && generation === this.pollGeneration; attempt += 1) {
      try {
        return await this.api.handshake();
      } catch (error) {
        lastError = error;
        await delay(Math.min(250 + attempt * 75, 1000));
      }
    }
    throw lastError ?? new Error("The daemon did not start");
  }

  private async refreshSnapshot(): Promise<void> {
    const snapshot = await this.api.snapshot();
    this.sendIssueNotifications(snapshot);
    this.snapshot = snapshot;
    if (snapshot.pending_dropbox_folder) this.selectedSyncMode = snapshot.sync_mode;
    if (!this.providerSelectionDirty || snapshot.provider === this.selectedProvider) {
      this.selectedProvider = snapshot.provider;
      this.providerSelectionDirty = false;
    }
    const snapshotProtection = snapshot.encryption_enabled ? "cryptomator" : "standard";
    if (!this.protectionSelectionDirty || snapshotProtection === this.selectedProtection) {
      this.selectedProtection = snapshotProtection;
      this.protectionSelectionDirty = false;
      this.remoteVaultPath = snapshot.encryption_vault_path || this.remoteVaultPath;
    }
    void this.syncFileActionRoot().catch(() => undefined);
    this.render();
    void this.syncTray();
  }

  private async pollStatus(generation: number): Promise<void> {
    try {
      while (generation === this.pollGeneration && this.connection === "connected") {
        await this.api.waitForStatus(30);
        if (generation !== this.pollGeneration) return;
        await this.refreshSnapshot();
      }
    } catch (error) {
      if (generation === this.pollGeneration) this.setDisconnected(error, true);
    }
  }

  private async pollEvents(generation: number): Promise<void> {
    try {
      while (generation === this.pollGeneration && this.connection === "connected") {
        const page = await this.api.waitForEvents(this.eventCursor.current, 30);
        if (generation !== this.pollGeneration) return;
        this.eventCursor.advance(page.cursor);
        if (page.events.length > 0) {
          this.addEvents(page.events);
          this.sendEventNotifications(page.events);
        }
      }
    } catch (error) {
      if (generation === this.pollGeneration) this.setDisconnected(error, true);
    }
  }

  private addEvents(events: SyncEvent[]): void {
    if (!this.snapshot) return;
    const known = new Set(this.snapshot.activity.map((event) => eventIdentity(event)));
    const additions = events.filter((event) => !known.has(eventIdentity(event)));
    this.snapshot = {
      ...this.snapshot,
      activity: [...additions, ...this.snapshot.activity].slice(0, 100),
    };
    this.render();
    void this.syncTray();
  }

  private sendEventNotifications(events: SyncEvent[]): void {
    if (!this.snapshot || !this.notificationsGranted) return;
    if (this.snapshot.notification_level > 15 || this.snapshot.notification_snooze > 0) return;

    const downloads = events.filter(
      (event) => event.direction === "down" && isCompletedSyncEvent(event),
    );
    for (const event of downloads.slice(0, 4)) {
      const name = basename(event.dbx_path);
      const verb = event.change_type === "removed" ? "Removed" : "Downloaded";
      notify(`${verb} ${name}`, event.dbx_path);
    }
    if (downloads.length > 4) {
      notify(
        `More ${providerLabel(this.snapshot.provider)} changes`,
        `${downloads.length - 4} more downloads completed.`,
      );
    }
  }

  private sendIssueNotifications(snapshot: AppSnapshot): void {
    const issues = allIssues(snapshot);
    const next = new Set(issues.map(issueIdentity));
    if (this.knownIssues && this.notificationsGranted) {
      for (const issue of issues) {
        if (this.knownIssues.has(issueIdentity(issue))) continue;
        const threshold = issue.fatal ? 40 : 30;
        if (snapshot.notification_level <= threshold) {
          notify(issue.title, issue.message || issue.dbx_path || "Open Maestral for details.");
        }
      }
    }
    this.knownIssues = next;
  }

  private setDisconnected(error: unknown, reconnect = false, reconnectDelay = 3000): void {
    this.pollGeneration += 1;
    if (reconnect) this.eventCursor.reset();
    this.connection = "disconnected";
    this.connectionError = errorMessage(error);
    if (this.fileActionQueue.length > 0) void showMainWindow();
    void this.syncFileActionRoot().catch(() => undefined);
    this.render();
    void this.api.updateTray({
      configName: this.api.configName,
      status: "Daemon unavailable",
      account: null,
      usage: null,
      recentChanges: [],
      paused: false,
      daemonAvailable: false,
      canOpenFolder: false,
      notificationsSnoozed: false,
    });
    if (reconnect && this.reconnectTimer === null) {
      this.reconnectTimer = window.setTimeout(() => void this.connect(), reconnectDelay);
    }
  }

  private render(): void {
    this.root.replaceChildren();
    if (this.connection !== "connected" || !this.snapshot) {
      this.root.append(this.renderConnection());
    } else if (this.snapshot.setup_phase !== "complete") {
      this.root.append(this.renderSetup());
    } else {
      this.root.append(this.renderShell());
    }
    if (this.toast) this.root.append(this.renderToast(this.toast));
    if (this.dialogMode && !this.fileActionDialog) {
      const dialog = this.renderAccountDialog(this.dialogMode);
      this.root.append(dialog);
      dialog.showModal();
    }
    if (this.fileActionDialog) {
      const dialog = this.renderFileActionDialog(this.fileActionDialog);
      this.root.append(dialog);
      dialog.showModal();
      window.queueMicrotask(() => dialog.querySelector<HTMLButtonElement>("button")?.focus());
    }
  }

  private renderConnection(): HTMLElement {
    const connecting = this.connection === "connecting";
    const card = h(
      "main",
      { className: "connection-view" },
      h("div", { className: "brand-mark brand-mark-large" }, icon("logo", 34)),
      h("h1", { text: "Maestral" }),
      h("p", {
        className: "connection-message",
        text: connecting ? "Starting the sync service…" : "Maestral could not reach the sync service.",
      }),
    );
    if (connecting) {
      card.append(h("div", { className: "spinner", role: "status", "aria-label": "Connecting" }));
    } else {
      card.append(
        h("p", { className: "error-detail", text: this.connectionError }),
        this.button("Try again", "primary", () => void this.connect(), "refresh"),
      );
    }
    return card;
  }

  private renderSetup(): HTMLElement {
    const snapshot = this.requireSnapshot();
    const phases = ["link", "encryption", "folder", "selective_sync"] as const;
    const step = Math.max(0, phases.indexOf(snapshot.setup_phase as (typeof phases)[number]));
    const finalStep = this.selectedSyncMode === "virtual" ? "Start" : "Folders";
    const shell = h(
      "main",
      { className: "setup-shell" },
      h(
        "header",
        { className: "setup-header" },
        h("div", { className: "brand-mark" }, icon("logo", 22)),
        h("span", { className: "brand-name", text: "Maestral" }),
      ),
      h(
        "ol",
        { className: "setup-progress", "aria-label": "Setup progress" },
        ...["Account", "Protection", "Local folder", finalStep].map((label, index) =>
          h(
            "li",
            {
              className: index === step ? "current" : index < step ? "complete" : "",
              "aria-current": index === step ? "step" : null,
            },
            h("span", { className: "step-number", text: index < step ? "✓" : index + 1 }),
            h("span", { text: label }),
          ),
        ),
      ),
    );

    if (snapshot.setup_phase === "link") shell.append(this.renderLinkStep());
    if (snapshot.setup_phase === "encryption") shell.append(this.renderProtectionStep());
    if (snapshot.setup_phase === "folder") shell.append(this.renderFolderStep());
    if (snapshot.setup_phase === "selective_sync") {
      shell.append(
        snapshot.sync_mode === "virtual"
          ? this.renderSmartSyncSetupStep()
          : this.renderSelectiveSetupStep(),
      );
    }
    return shell;
  }

  private renderLinkStep(): HTMLElement {
    const provider = this.selectedProvider;
    const protection = this.selectedProtection;
    const label = providerLabel(provider);
    const usesCode = providerUsesAuthCode(provider);
    const providerOptions: Array<{
      provider: StorageProvider;
      title: string;
      help: string;
    }> = [
      {
        provider: "dropbox",
        title: "Dropbox",
        help: "Use a Dropbox account and paste its authorisation code.",
      },
      {
        provider: "google_drive",
        title: "Google Drive",
        help: "Use a Google account with browser approval on this computer.",
      },
    ];
    const connect = this.button(
      this.busyAction === "link"
        ? provider === "google_drive"
          ? "Waiting for Google…"
          : "Connecting…"
        : `Connect ${label}`,
      "primary",
      () => void this.linkAccount(),
      provider === "google_drive" ? "external" : undefined,
    );
    connect.disabled = this.busyAction !== null;
    const authControls: Child[] = usesCode
      ? [
          this.button(
            this.authOpened ? "Open Dropbox again" : "Open Dropbox",
            "secondary",
            () => void this.openDropboxAuth(),
            "external",
          ),
          h(
            "div",
            { className: "field" },
            h("label", { for: "auth-code", text: "Dropbox authorisation code" }),
            h("input", {
              id: "auth-code",
              className: "text-input code-input",
              type: "text",
              autocomplete: "one-time-code",
              spellcheck: false,
              value: this.authCode,
              placeholder: "Paste the code from Dropbox",
              oninput: (event: Event) => {
                this.authCode = inputValue(event).trim();
              },
            }),
          ),
        ]
      : [
          h("p", {
            className: "provider-auth-note",
            text: "Google returns the approval through a local browser address. You do not need to paste a code.",
          }),
        ];

    return h(
      "section",
      { className: "setup-card", "aria-labelledby": "setup-title" },
      h("p", { className: "eyebrow", text: "Step 1 of 4" }),
      h("h1", { id: "setup-title", text: "Connect a storage account" }),
      h("p", {
        className: "lead",
        text: "Choose the service that Maestral will sync with this computer.",
      }),
      h(
        "fieldset",
        { className: "selective-mode-control provider-control" },
        h("legend", { text: "Storage service" }),
        h(
          "div",
          { className: "selective-mode-options" },
          ...providerOptions.map((option) =>
            h(
              "label",
              { className: "selective-mode-option" },
              h("input", {
                type: "radio",
                name: "storage-provider",
                value: option.provider,
                checked: provider === option.provider,
                disabled: this.busyAction !== null,
                onchange: (event: Event) => {
                  if (checked(event)) this.selectStorageProvider(option.provider);
                },
              }),
              h(
                "span",
                {},
                h("span", { className: "selective-mode-title", text: option.title }),
                h("span", { className: "selective-mode-help", text: option.help }),
              ),
            ),
          ),
        ),
      ),
      h(
        "fieldset",
        { className: "selective-mode-control protection-control" },
        h("legend", { text: "Remote file protection" }),
        h(
          "div",
          { className: "selective-mode-options" },
          h(
            "label",
            { className: "selective-mode-option" },
            h("input", {
              type: "radio",
              name: "remote-protection",
              value: "standard",
              checked: protection === "standard",
              disabled: this.busyAction !== null,
              onchange: (event: Event) => {
                if (checked(event)) this.selectRemoteProtection("standard");
              },
            }),
            h(
              "span",
              {},
              h("span", { className: "selective-mode-title", text: "Standard remote storage" }),
              h("span", {
                className: "selective-mode-help",
                text: `Keep files in their normal ${label} format.`,
              }),
            ),
          ),
          h(
            "label",
            { className: "selective-mode-option" },
            h("input", {
              type: "radio",
              name: "remote-protection",
              value: "cryptomator",
              checked: protection === "cryptomator",
              disabled: this.busyAction !== null,
              onchange: (event: Event) => {
                if (checked(event)) this.selectRemoteProtection("cryptomator");
              },
            }),
            h(
              "span",
              {},
              h("span", { className: "selective-mode-title", text: "Cryptomator encryption" }),
              h("span", {
                className: "selective-mode-help",
                text: "Encrypt remote files inside a format-8 vault.",
              }),
            ),
          ),
        ),
        protection === "cryptomator"
          ? h(
              "div",
              { className: "protection-detail" },
              h(
                "div",
                { className: "field" },
                h("label", { for: "remote-vault-path", text: "Remote vault path" }),
                h("input", {
                  id: "remote-vault-path",
                  className: `text-input code-input${this.vaultPathError ? " invalid" : ""}`,
                  type: "text",
                  value: this.remoteVaultPath,
                  placeholder: DEFAULT_REMOTE_VAULT_PATH,
                  spellcheck: false,
                  "aria-invalid": Boolean(this.vaultPathError),
                  "aria-describedby": "remote-vault-help remote-vault-error",
                  oninput: (event: Event) => {
                    this.remoteVaultPath = inputValue(event);
                    this.clearVaultPathError();
                  },
                  onblur: () => this.render(),
                }),
                h("p", {
                  id: "remote-vault-help",
                  className: "field-help",
                  text: `Maestral will create or open this folder in ${label}.`,
                }),
                h("p", {
                  id: "remote-vault-error",
                  className: "field-error",
                  role: "alert",
                  text: this.vaultPathError,
                }),
              ),
            )
          : null,
      ),
      h(
        "div",
        { className: "provider-auth" },
        h("h2", { text: `Authorise ${label}` }),
        h("p", {
          text: usesCode
            ? "Open Dropbox, approve access, then paste the code that Dropbox gives you."
            : "Maestral opens Google in your browser. Approve access there, then return to this app.",
        }),
        ...authControls,
      ),
      h(
        "label",
        { className: "check-row" },
        h("input", {
          type: "checkbox",
          checked: this.allowPlaintextKeyring,
          onchange: (event: Event) => {
            this.allowPlaintextKeyring = checked(event);
          },
        }),
        h(
          "span",
          {},
          h("span", { className: "check-title", text: "Allow plain-text token storage" }),
          h("span", {
            className: "check-help",
            text: `Use this only when your system cannot store the ${label} token in a secure keyring.`,
          }),
        ),
      ),
      h("footer", { className: "setup-actions" }, connect),
    );
  }

  private renderProtectionStep(): HTMLElement {
    const snapshot = this.requireSnapshot();
    const creating = this.vaultSetupMode === "create";
    const submit = this.button(
      this.busyAction === "vault"
        ? creating
          ? "Creating vault…"
          : "Opening vault…"
        : creating
          ? "Create encrypted vault"
          : "Attach encrypted vault",
      "primary",
      () => void this.finishVaultProtection(),
    );
    submit.disabled = this.busyAction !== null;

    const vaultModes: Array<{ mode: VaultSetupMode; title: string; help: string }> = [
      {
        mode: "create",
        title: "Create a new vault",
        help: "Make a new Cryptomator format-8 vault at this remote path.",
      },
      {
        mode: "attach",
        title: "Attach an existing vault",
        help: "Open an existing Cryptomator format-8 vault at this remote path.",
      },
    ];

    return h(
      "section",
      { className: "setup-card", "aria-labelledby": "setup-title" },
      h("p", { className: "eyebrow", text: "Step 2 of 4" }),
      h("h1", { id: "setup-title", text: "Set up the encrypted vault" }),
      h("p", {
        className: "lead",
        text: `Create a vault or attach one at ${snapshot.encryption_vault_path}.`,
      }),
      h(
        "aside",
        { className: "privacy-panel" },
        icon("lock", 20),
        h(
          "div",
          {},
          h("h2", { text: "Your local files stay plaintext" }),
          h("p", {
            text: "Maestral encrypts the remote vault. It stores the vault password only in your system keyring and keeps no plain-text copy.",
          }),
        ),
      ),
      h(
        "fieldset",
        { className: "selective-mode-control vault-mode-control" },
        h("legend", { text: "Vault setup" }),
        h(
          "div",
          { className: "selective-mode-options" },
          ...vaultModes.map((option) =>
            h(
              "label",
              { className: "selective-mode-option" },
              h("input", {
                type: "radio",
                name: "vault-setup",
                value: option.mode,
                checked: this.vaultSetupMode === option.mode,
                disabled: this.busyAction !== null,
                onchange: (event: Event) => {
                  if (checked(event)) this.selectVaultSetupMode(option.mode);
                },
              }),
              h(
                "span",
                {},
                h("span", { className: "selective-mode-title", text: option.title }),
                h("span", { className: "selective-mode-help", text: option.help }),
              ),
            ),
          ),
        ),
      ),
      h(
        "div",
        { className: creating ? "password-fields" : "password-fields password-fields-single" },
        h(
          "div",
          { className: "field" },
          h("label", { for: "vault-password", text: "Vault password" }),
          h("input", {
            id: "vault-password",
            className: `text-input${this.vaultPasswordError ? " invalid" : ""}`,
            type: "password",
            autocomplete: creating ? "new-password" : "current-password",
            value: this.vaultPassword,
            "aria-invalid": Boolean(this.vaultPasswordError),
            "aria-describedby": "vault-password-help vault-password-error",
            oninput: (event: Event) => {
              this.vaultPassword = inputValue(event);
              this.clearVaultPasswordError();
            },
          }),
        ),
        creating
          ? h(
              "div",
              { className: "field" },
              h("label", { for: "vault-password-confirmation", text: "Confirm password" }),
              h("input", {
                id: "vault-password-confirmation",
                className: `text-input${this.vaultPasswordError ? " invalid" : ""}`,
                type: "password",
                autocomplete: "new-password",
                value: this.vaultPasswordConfirmation,
                "aria-invalid": Boolean(this.vaultPasswordError),
                "aria-describedby": "vault-password-help vault-password-error",
                oninput: (event: Event) => {
                  this.vaultPasswordConfirmation = inputValue(event);
                  this.clearVaultPasswordError();
                },
              }),
            )
          : null,
      ),
      h("p", {
        id: "vault-password-help",
        className: "field-help vault-password-help",
        text: creating
          ? "Keep this password safe. You need it to open the vault on another computer."
          : "Enter the password for the vault at the remote path above.",
      }),
      h("p", {
        id: "vault-password-error",
        className: "field-error",
        role: "alert",
        text: this.vaultPasswordError,
      }),
      h("footer", { className: "setup-actions" }, submit),
    );
  }

  private renderFolderStep(): HTMLElement {
    const snapshot = this.requireSnapshot();
    const provider = snapshot.provider;
    const label = providerLabel(provider);
    const smartSyncAvailable = snapshot.virtual_files.supported;
    const riskyPath =
      provider === "dropbox" && looksLikeOfficialDropboxFolder(this.selectedLocalPath);
    const pathInput = h("input", {
      id: "local-folder",
      className: `text-input${riskyPath || this.localPathError ? " invalid" : ""}`,
      type: "text",
      value: this.selectedLocalPath,
      placeholder: "Choose a folder",
      "aria-invalid": riskyPath || Boolean(this.localPathError),
      "aria-describedby": "folder-warning folder-error",
      oninput: (event: Event) => {
        this.selectedLocalPath = inputValue(event);
        this.localPathError = "";
        this.confirmedSeparateFolder = false;
      },
      onblur: () => this.render(),
    });
    const continueButton = this.button(
      this.busyAction === "folder" ? "Creating folder…" : "Continue",
      "primary",
      () => void this.createLocalFolder(),
    );
    continueButton.disabled =
      this.busyAction !== null ||
      !this.selectedLocalPath ||
      riskyPath ||
      !this.confirmedSeparateFolder ||
      (this.selectedSyncMode === "virtual" && !smartSyncAvailable);

    return h(
      "section",
      { className: "setup-card", "aria-labelledby": "setup-title" },
      h("p", { className: "eyebrow", text: "Step 3 of 4" }),
      h("h1", { id: "setup-title", text: "Choose a separate local folder" }),
      h("p", {
        className: "lead",
        text: `Choose how ${label} files use disk space, then choose Maestral's folder.`,
      }),
      h(
        "fieldset",
        { className: "selective-mode-control sync-mode-control" },
        h("legend", { text: "Local file storage" }),
        h(
          "div",
          { className: "selective-mode-options" },
          h(
            "label",
            { className: "selective-mode-option" },
            h("input", {
              type: "radio",
              name: "sync-mode",
              value: "mirror",
              checked: this.selectedSyncMode === "mirror",
              disabled: this.busyAction !== null,
              onchange: (event: Event) => {
                if (checked(event)) {
                  this.selectedSyncMode = "mirror";
                  this.render();
                }
              },
            }),
            h(
              "span",
              {},
              h("span", { className: "selective-mode-title", text: "Keep files downloaded" }),
              h("span", {
                className: "selective-mode-help",
                text: "Store selected files on this computer and sync local changes.",
              }),
            ),
          ),
          h(
            "label",
            { className: `selective-mode-option${smartSyncAvailable ? "" : " disabled"}` },
            h("input", {
              type: "radio",
              name: "sync-mode",
              value: "virtual",
              checked: this.selectedSyncMode === "virtual",
              disabled: this.busyAction !== null || !smartSyncAvailable,
              onchange: (event: Event) => {
                if (checked(event)) {
                  this.selectedSyncMode = "virtual";
                  this.render();
                }
              },
            }),
            h(
              "span",
              {},
              h("span", { className: "selective-mode-title", text: "Use Smart Sync" }),
              h("span", {
                className: "selective-mode-help",
                text: smartSyncAvailable
                  ? "Show all files, then download file content when you open or pin it."
                  : "Smart Sync is not available on this system.",
              }),
            ),
          ),
        ),
      ),
      h(
        "aside",
        { id: "folder-warning", className: "warning-panel" },
        icon("alert", 20),
        h(
          "div",
          {},
          h("h2", { text: `Do not share a folder with the ${label} app` }),
          h("p", {
            text: "Never point both apps at the same local folder, even if you do not run them together. Create a separate folder for Maestral.",
          }),
        ),
      ),
      h(
        "div",
        { className: "field" },
        h("label", { for: "local-folder", text: "Maestral folder" }),
        h(
          "div",
          { className: "path-picker" },
          pathInput,
          this.button("Choose…", "secondary", () => void this.pickLocalFolder(), "folder"),
        ),
        h("p", {
          id: "folder-error",
          className: "field-error",
          role: "alert",
          text: riskyPath
            ? `That looks like the official ${label} folder. Choose another folder, such as ${label} (Maestral).`
            : this.localPathError,
        }),
      ),
      h(
        "label",
        { className: "check-row" },
        h("input", {
          type: "checkbox",
          checked: this.confirmedSeparateFolder,
          onchange: (event: Event) => {
            this.confirmedSeparateFolder = checked(event);
            this.render();
          },
        }),
        h(
          "span",
          {},
          h("span", { className: "check-title", text: "Use this folder only with Maestral" }),
          h("span", {
            className: "check-help",
            text: `I will not use it with the official ${label} app, now or later.`,
          }),
        ),
      ),
      h("footer", { className: "setup-actions" }, continueButton),
    );
  }

  private renderSelectiveSetupStep(): HTMLElement {
    const hasChanges = this.hasSelectiveSyncChanges();
    const startButton = this.button(
      this.busyAction === "start-sync"
        ? hasChanges
          ? "Saving and starting…"
          : "Starting sync…"
        : "Start sync",
      "primary",
      () => void this.finishSetup(),
    );
    startButton.disabled = this.busyAction !== null;

    return h(
      "section",
      { className: "setup-card setup-card-wide", "aria-labelledby": "setup-title" },
      h("p", { className: "eyebrow", text: "Step 4 of 4" }),
      h("h1", { id: "setup-title", text: "Choose folders to sync" }),
      h("p", {
        className: "lead",
        text: "Choose a sync mode, then select the folders that you want on this computer.",
      }),
      this.renderSelectiveModeControl(),
      this.renderSelectiveTools(),
      this.renderSelectiveWarning(),
      this.renderFolderTree(),
      h("footer", { className: "setup-actions" }, startButton),
    );
  }

  private renderSmartSyncSetupStep(): HTMLElement {
    const startButton = this.button(
      this.busyAction === "start-sync" ? "Starting Smart Sync…" : "Start Smart Sync",
      "primary",
      () => void this.finishSetup(),
    );
    startButton.disabled = this.busyAction !== null;

    return h(
      "section",
      { className: "setup-card", "aria-labelledby": "setup-title" },
      h("p", { className: "eyebrow", text: "Step 4 of 4" }),
      h("h1", { id: "setup-title", text: "Start Smart Sync" }),
      h("p", {
        className: "lead",
        text: "All cloud files will appear in the Maestral folder without using their full disk space.",
      }),
      h(
        "aside",
        { className: "privacy-panel" },
        icon("file", 20),
        h(
          "div",
          {},
          h("h2", { text: "Files download when you need them" }),
          h("p", {
            text: "Open a file to download its content. Pin files that must stay available without a network connection.",
          }),
        ),
      ),
      h("footer", { className: "setup-actions" }, startButton),
    );
  }

  private renderShell(): HTMLElement {
    return h(
      "div",
      { className: "app-shell" },
      this.renderSidebar(),
      h("main", { className: "content" }, this.renderScreen()),
    );
  }

  private renderSidebar(): HTMLElement {
    const snapshot = this.requireSnapshot();
    const issueCount = snapshot.sync_errors.length + snapshot.fatal_errors.length;
    const nav: Array<{ id: Screen; label: string; icon: IconName; badge?: number }> = [
      { id: "activity", label: "Activity", icon: "activity" },
      { id: "issues", label: "Sync issues", icon: "alert", badge: issueCount },
      ...(snapshot.sync_mode === "mirror"
        ? [{ id: "selective" as const, label: "Selective sync", icon: "folders" as const }]
        : []),
      { id: "settings", label: "Settings", icon: "settings" },
    ];
    const aside = h(
      "aside",
      { className: "sidebar" },
      h(
        "div",
        { className: "sidebar-brand" },
        h("div", { className: "brand-mark" }, icon("logo", 22)),
        h("span", { className: "brand-name", text: "Maestral" }),
      ),
      h(
        "nav",
        { className: "nav-list", "aria-label": "Main navigation" },
        ...nav.map((item) => {
          const button = h(
            "button",
            {
              className: `nav-item${this.screen === item.id ? " selected" : ""}`,
              type: "button",
              "aria-current": this.screen === item.id ? "page" : null,
              onclick: () => {
                this.screen = item.id;
                this.render();
                if (item.id === "selective") void this.loadRootFolders();
              },
            },
            icon(item.icon, 19),
            h("span", { text: item.label }),
          );
          if (item.badge) button.append(h("span", { className: "nav-badge", text: item.badge }));
          return button;
        }),
      ),
    );

    if (snapshot.account) {
      aside.append(
        h(
          "div",
          { className: "account-chip" },
          h("span", {
            className: "avatar",
            "aria-hidden": "true",
            text: initials(snapshot.account.display_name || snapshot.account.email),
          }),
          h(
            "span",
            { className: "account-copy" },
            h("span", { className: "account-name", text: snapshot.account.display_name }),
            h("span", { className: "account-email", text: snapshot.account.email }),
          ),
        ),
      );
    }
    return aside;
  }

  private renderScreen(): Child {
    switch (this.screen) {
      case "issues":
        return this.renderIssues();
      case "selective":
        return this.renderSelectiveSync();
      case "settings":
        return this.renderSettings();
      default:
        return this.renderActivity();
    }
  }

  private renderPageHeader(title: string, description: string, action?: Child): HTMLElement {
    return h(
      "header",
      { className: "page-header" },
      h("div", {}, h("h1", { text: title }), h("p", { text: description })),
      action,
    );
  }

  private renderActivity(): HTMLElement {
    const snapshot = this.requireSnapshot();
    const provider = providerLabel(snapshot.provider);
    const status = statusPresentation(snapshot);
    const canRetryRoot = snapshot.fatal_errors.some(canRetryConfiguredRoot);
    const activities = [...snapshot.activity]
      .sort((a, b) => eventTime(b) - eventTime(a))
      .slice(0, 30);
    const toggleButton = canRetryRoot
      ? this.button(
          this.busyAction === "retry-root" ? "Retrying…" : "Retry",
          "primary",
          () => void this.retryDropboxRoot(),
          "refresh",
        )
      : this.button(
          snapshot.paused ? "Resume sync" : "Pause sync",
          "secondary",
          () => void this.toggleSync(),
          snapshot.paused ? "play" : "pause",
        );
    toggleButton.disabled = this.busyAction !== null;
    const openButton = this.button(
      "Open folder",
      "secondary",
      () => void revealPath(snapshot.dropbox_path),
      "folder",
    );
    openButton.disabled = !snapshot.dropbox_path || canRetryRoot;

    const page = h(
      "div",
      { className: "page" },
      this.renderPageHeader("Activity", `Your ${provider} status and recent changes.`),
      h(
        "section",
        { className: `status-card ${status.tone}`, "aria-label": "Sync status" },
        h("div", { className: "status-orb", "aria-hidden": "true" }, status.icon),
        h(
          "div",
          { className: "status-copy" },
          h("p", { className: "status-label", text: status.label }),
          h("p", { className: "status-detail", text: status.detail }),
        ),
        h("div", { className: "status-actions" }, toggleButton, openButton),
      ),
    );

    if (snapshot.space_usage) page.append(this.renderUsage(snapshot));
    page.append(
      h(
        "section",
        { className: "section-block", "aria-labelledby": "recent-title" },
        h(
          "div",
          { className: "section-heading" },
          h("h2", { id: "recent-title", text: "Recent changes" }),
          h("span", { className: "section-meta", text: `${activities.length} shown` }),
        ),
        activities.length > 0
          ? h("div", { className: "activity-list" }, ...activities.map((event) => this.renderActivityRow(event)))
          : this.emptyState("activity", "No recent changes", "New uploads and downloads will appear here."),
      ),
    );
    return page;
  }

  private renderUsage(snapshot: AppSnapshot): HTMLElement {
    const usage = snapshot.space_usage!;
    const percent = usagePercent(usage.used, usage.allocated);
    const provider = providerLabel(snapshot.provider);
    return h(
      "section",
      { className: "usage-card", "aria-label": `${provider} storage` },
      h(
        "div",
        {},
        h("p", { className: "usage-title", text: `${provider} storage` }),
        h("p", {
          className: "usage-copy",
          text:
            usage.allocated > 0
              ? `${formatBytes(usage.used, "0 B")} of ${formatBytes(usage.allocated, "0 B")} used`
              : `${formatBytes(usage.used, "0 B")} used`,
        }),
      ),
      h(
        "div",
        {
          className: "usage-track",
          role: "progressbar",
          "aria-label": `${provider} storage used`,
          "aria-valuenow": Math.round(percent),
          "aria-valuemin": 0,
          "aria-valuemax": 100,
        },
        h("span", { className: "usage-fill", style: `transform: scaleX(${percent / 100})` }),
      ),
    );
  }

  private renderActivityRow(event: SyncEvent): HTMLElement {
    const directionLabel = event.direction === "up" ? "Uploaded" : "Downloaded";
    const current = !isCompletedSyncEvent(event);
    const progress = event.size > 0 ? Math.min(100, (event.completed / event.size) * 100) : 0;
    return h(
      "article",
      { className: "activity-row" },
      h(
        "div",
        { className: `event-icon ${event.direction}` },
        icon(event.direction === "up" ? "arrow-up" : "arrow-down", 17),
      ),
      h(
        "div",
        { className: "event-copy" },
        h("p", { className: "event-name", text: basename(event.dbx_path) }),
        h("p", { className: "event-path", text: event.dbx_path }),
        current && event.size > 0
          ? h(
              "div",
              {
                className: "event-progress",
                role: "progressbar",
                "aria-valuenow": Math.round(progress),
                "aria-valuemin": 0,
                "aria-valuemax": 100,
              },
              h("span", { style: `transform: scaleX(${progress / 100})` }),
            )
          : null,
      ),
      h(
        "div",
        { className: "event-meta" },
        h("span", { text: current ? capitalise(event.status) : directionLabel }),
        h("time", { text: formatRelativeTime(eventTime(event)) }),
      ),
    );
  }

  private renderIssues(): HTMLElement {
    const snapshot = this.requireSnapshot();
    const issues = [...snapshot.fatal_errors, ...snapshot.sync_errors];
    const clear = this.button("Clear stopped errors", "secondary", () =>
      void this.perform("clear-errors", () => this.api.clearFatalErrors(), "Stopped errors cleared"), "check");
    clear.disabled = snapshot.fatal_errors.length === 0 || this.busyAction !== null;

    return h(
      "div",
      { className: "page" },
      this.renderPageHeader(
        "Sync issues",
        "Files that need your attention appear here.",
        snapshot.fatal_errors.length ? clear : null,
      ),
      issues.length > 0
        ? h(
            "section",
            { className: "issue-list", "aria-label": "Current sync issues" },
            ...issues.map((issue) => this.renderIssue(issue)),
          )
        : this.emptyState("check", "No sync issues", "Maestral has not found a problem."),
    );
  }

  private renderIssue(issue: SyncIssue): HTMLElement {
    const action = canRetryConfiguredRoot(issue)
      ? this.button(
          this.busyAction === "retry-root" ? "Retrying…" : "Retry",
          "primary",
          () => void this.retryDropboxRoot(),
          "refresh",
        )
      : issue.local_path
        ? this.button("Show file", "quiet", () => void revealPath(issue.local_path!), "folder")
        : null;
    if (action) action.disabled = this.busyAction !== null;
    return h(
      "article",
      { className: `issue-card${issue.fatal ? " fatal" : ""}` },
      h("div", { className: "issue-icon" }, icon("alert", 19)),
      h(
        "div",
        { className: "issue-copy" },
        h("h2", { text: issue.title }),
        h("p", { text: issue.message }),
        issue.dbx_path ? h("code", { text: issue.dbx_path }) : null,
      ),
      action,
    );
  }

  private renderSelectiveSync(): HTMLElement {
    const provider = providerLabel(this.requireSnapshot().provider);
    const hasChanges = this.hasSelectiveSyncChanges();
    const apply = this.button(
      this.busyAction === "selective-sync" ? "Applying…" : "Apply changes",
      "primary",
      () => void this.applySelectiveSync(),
    );
    apply.disabled = !hasChanges || this.busyAction !== null;
    const discard = this.button("Discard", "secondary", () => {
      this.selectiveSyncDraft = null;
      this.render();
    });
    discard.disabled = !hasChanges || this.busyAction !== null;

    return h(
      "div",
      { className: "page" },
      this.renderPageHeader("Selective sync", `Choose which ${provider} folders stay on this computer.`),
      this.selectiveActionItems.length > 0
        ? h(
            "aside",
            {
              className: "file-action-context",
              "aria-labelledby": "file-action-context-title",
            },
            h(
              "div",
              {},
              h("h2", { id: "file-action-context-title", text: "Selected in the file manager" }),
              h("p", {
                text: this.selectiveActionItems.map((item) => item.providerPath).join(", "),
              }),
            ),
            this.button("Dismiss", "quiet", () => {
              this.selectiveActionItems = [];
              this.render();
            }),
          )
        : null,
      h(
        "aside",
        { className: "info-panel" },
        h("p", {
          text: `Maestral applies the mode and the full folder selection together. Files removed here stay in ${provider}.`,
        }),
      ),
      this.renderSelectiveModeControl(),
      this.renderSelectiveTools(),
      this.renderSelectiveWarning(),
      h(
        "section",
        { className: "tree-card", "aria-labelledby": "folders-title" },
        h(
          "div",
          { className: "section-heading tree-heading" },
          h("h2", { id: "folders-title", text: `${provider} folders` }),
          this.button("Reload", "quiet", () => void this.loadRootFolders(true), "refresh"),
        ),
        this.renderFolderTree(),
      ),
      h(
        "footer",
        { className: "selection-actions" },
        h("p", {
          className: "selection-save-status",
          role: "status",
          "aria-live": "polite",
          text: hasChanges ? "You have unapplied selective-sync changes." : "Your selection is up to date.",
        }),
        h("div", { className: "button-group" }, discard, apply),
      ),
    );
  }

  private renderSelectiveModeControl(): HTMLElement {
    const selection = this.currentSelectiveSync();
    const options: Array<{
      mode: SelectiveSyncMode;
      title: string;
      help: string;
    }> = [
      {
        mode: "exclude",
        title: "Sync everything except selected folders",
        help: "Start with all folders on this computer. Clear folders that should stay online only.",
      },
      {
        mode: "include",
        title: "Sync selected folders only",
        help: "Start with no local folders. Select only the folders that this computer needs.",
      },
    ];

    return h(
      "fieldset",
      { className: "selective-mode-control" },
      h("legend", { text: "Sync mode" }),
      h(
        "div",
        { className: "selective-mode-options" },
        ...options.map((option) =>
          h(
            "label",
            { className: "selective-mode-option" },
            h("input", {
              type: "radio",
              name: "selective-sync-mode",
              value: option.mode,
              checked: selection.mode === option.mode,
              disabled: this.busyAction !== null,
              onchange: (event: Event) => {
                if (checked(event)) this.changeSelectiveMode(option.mode);
              },
            }),
            h(
              "span",
              {},
              h("span", { className: "selective-mode-title", text: option.title }),
              h("span", { className: "selective-mode-help", text: option.help }),
            ),
          ),
        ),
      ),
    );
  }

  private renderSelectiveTools(): HTMLElement {
    const provider = providerLabel(this.requireSnapshot().provider);
    const selection = this.currentSelectiveSync();
    const allPaths = selection.mode === "exclude" ? [] : ["/"];
    const noPaths = selection.mode === "exclude" ? ["/"] : [];
    const syncAll = this.button("Sync all", "quiet", () => {
      this.setSelectiveSyncDraft(selection.mode, allPaths);
    });
    const syncNone = this.button("Sync none", "quiet", () => {
      this.setSelectiveSyncDraft(selection.mode, noPaths);
    });
    syncAll.disabled = this.busyAction !== null || samePaths(selection.paths, allPaths);
    syncNone.disabled = this.busyAction !== null || samePaths(selection.paths, noPaths);

    return h(
      "div",
      { className: "selective-tools", "aria-label": "Folder selection shortcuts" },
      h("p", {
        text:
          selection.mode === "exclude"
            ? `Checked folders sync. Cleared folders stay in ${provider}.`
            : "Only checked folders sync to this computer.",
      }),
      h("div", { className: "button-group" }, syncAll, syncNone),
    );
  }

  private renderSelectiveWarning(): HTMLElement | null {
    const provider = providerLabel(this.requireSnapshot().provider);
    const selection = this.currentSelectiveSync();
    const syncsNone =
      (selection.mode === "include" && selection.paths.length === 0) ||
      (selection.mode === "exclude" && selection.paths.includes("/"));
    if (!syncsNone) return null;

    return h(
      "aside",
      { className: "warning-panel selective-warning", role: "status" },
      icon("alert", 18),
      h(
        "div",
        {},
        h("h2", { text: "No folders are selected" }),
        h("p", {
          text: `Applying this choice removes managed ${provider} files from this computer. The files stay in ${provider}.`,
        }),
      ),
    );
  }

  private renderFolderTree(): HTMLElement {
    const provider = providerLabel(this.requireSnapshot().provider);
    if (this.foldersLoading && this.folders.length === 0) {
      return h(
        "div",
        { className: "tree-loading", role: "status" },
        h("span", { className: "spinner spinner-small" }),
        `Loading ${provider} folders…`,
      );
    }
    if (this.folderError) {
      return h(
        "div",
        { className: "tree-error", role: "alert" },
        h("p", { text: this.folderError }),
        this.button("Try again", "secondary", () => void this.loadRootFolders(true), "refresh"),
      );
    }
    if (this.folders.length === 0) {
      const selection = this.currentSelectiveSync();
      const rootState = selectionState("/", selection.mode, selection.paths);
      return this.emptyState(
        "folder",
        "No folders found",
        rootState === "excluded"
          ? `No ${provider} items are selected for this computer.`
          : `Files in the ${provider} root will still sync.`,
      );
    }
    return h(
      "div",
      { className: "folder-tree", role: "tree", "aria-label": `${provider} folders` },
      ...this.folders.map((node) => this.renderFolderNode(node, 1)),
    );
  }

  private renderFolderNode(node: FolderTreeNode, level: number): HTMLElement {
    const selection = this.currentSelectiveSync();
    const state = selectionState(node.path_lower, selection.mode, selection.paths);
    const inherited = selectionIsInherited(node.path_lower, selection.paths);
    const inheritedLabel =
      state === "included"
        ? `${node.name} syncs because its parent is selected`
        : `${node.name} does not sync because its parent is selected`;
    const checkbox = h("input", {
      className: "folder-checkbox",
      type: "checkbox",
      checked: state !== "excluded",
      indeterminate: state === "mixed",
      disabled: inherited || this.busyAction !== null,
      "aria-label": inherited ? inheritedLabel : `Sync ${node.name}`,
      onchange: (event: Event) => this.toggleFolder(node.path_lower, checked(event)),
    });
    const expand = h(
      "button",
      {
        className: `tree-toggle${node.expanded ? " expanded" : ""}`,
        type: "button",
        "aria-label": node.expanded ? `Collapse ${node.name}` : `Expand ${node.name}`,
        "aria-expanded": node.expanded,
        onclick: () => void this.toggleFolderExpanded(node),
      },
      node.loading ? h("span", { className: "spinner spinner-tiny" }) : icon("chevron", 16),
    );
    const item = h(
      "div",
      {
        className: `tree-item${this.selectiveActionItems.some(
          (item) => item.providerPath.toLowerCase() === node.path_lower,
        ) ? " file-action-target" : ""}`,
        role: "treeitem",
        tabindex: -1,
        dataset: { providerPath: node.path_lower },
        "aria-level": level,
        "aria-expanded": node.expanded,
        "aria-checked": state === "mixed" ? "mixed" : state === "included",
      },
      h(
        "div",
        { className: "tree-row", style: `--tree-depth: ${level - 1}` },
        expand,
        checkbox,
        icon("folder", 18),
        h("span", { className: "tree-name", text: node.name }),
        h("span", {
          className: `selection-label ${state}`,
          text: inherited
            ? state === "excluded"
              ? "Not synced by parent"
              : "Synced by parent"
            : state === "excluded"
              ? "Not synced"
              : state === "mixed"
                ? "Some items"
                : "Synced",
        }),
      ),
    );
    if (node.expanded && node.children) {
      item.append(
        h(
          "div",
          { role: "group" },
          ...node.children.map((child) => this.renderFolderNode(child, level + 1)),
        ),
      );
    }
    return item;
  }

  private renderSettings(): HTMLElement {
    const snapshot = this.requireSnapshot();
    const provider = providerLabel(snapshot.provider);
    const notificationLevel = String(snapshot.notification_level);
    const downloadMbps = snapshot.bandwidth_limit_down / 1_000_000;
    const uploadMbps = snapshot.bandwidth_limit_up / 1_000_000;

    return h(
      "div",
      { className: "page settings-page" },
      this.renderPageHeader("Settings", "Change how Maestral starts, syncs, and notifies you."),
      this.settingsGroup(
        "General",
        this.toggleSetting(
          "Start Maestral when I sign in",
          "Keep sync available after a restart.",
          this.autostart,
          (enabled) => void this.changeAutostart(enabled),
        ),
        this.selectSetting(
          "Tray icon colour",
          "Choose an icon colour if the desktop panel does not detect its theme.",
          this.trayIconTheme,
          [
            ["system", "Match the system"],
            ["light", "Light icon"],
            ["dark", "Dark icon"],
          ],
          (value) => void this.changeTrayIconTheme(parseTrayIconTheme(value)),
        ),
        this.toggleSetting(
          "Native notifications",
          "Show completed downloads and sync problems.",
          snapshot.notification_level < 100 && this.notificationsGranted,
          (enabled) => void this.changeNotifications(enabled),
        ),
        this.selectSetting(
          "Notify me about",
          "The daemon filters events before the app shows them.",
          notificationLevel,
          [
            ["15", "All file changes"],
            ["30", "Sync issues"],
            ["40", "Stopped sync only"],
            ["100", "Nothing"],
          ],
          (value) => void this.changeNotificationLevel(Number(value)),
        ),
        this.selectSetting(
          "Snooze file notifications",
          "Errors still appear while file notifications are quiet.",
          snapshot.notification_snooze > 0 ? "active" : "0",
          [
            ["0", "Not snoozed"],
            ["30", "30 minutes"],
            ["60", "1 hour"],
            ["480", "8 hours"],
            ...(snapshot.notification_snooze > 0
              ? [["active", `${Math.ceil(snapshot.notification_snooze)} minutes left`] as [string, string]]
              : []),
          ],
          (value) =>
            void this.setDaemonProperty(
              "notification_snooze",
              value === "active" ? snapshot.notification_snooze : Number(value),
              Number(value) > 0 ? "Notifications snoozed" : "Notifications resumed",
            ),
        ),
      ),
      this.settingsGroup(
        "Files",
        this.selectSetting(
          "Symbolic links",
          `${provider} cannot sync symbolic links. Choose whether Maestral reports or leaves them alone.`,
          snapshot.ignore_symlinks ? "ignore" : "issue",
          [
            ["issue", "Show a sync issue"],
            ["ignore", "Leave them unchanged"],
          ],
          (value) => void this.changeSymlinkPolicy(value === "ignore"),
        ),
      ),
      this.settingsGroup(
        "Bandwidth",
        this.numberSetting(
          "Download limit",
          `Current: ${formatRate(snapshot.bandwidth_limit_down)}`,
          downloadMbps,
          (value) => void this.setBandwidth("bandwidth_limit_down", value),
        ),
        this.numberSetting(
          "Upload limit",
          `Current: ${formatRate(snapshot.bandwidth_limit_up)}`,
          uploadMbps,
          (value) => void this.setBandwidth("bandwidth_limit_up", value),
        ),
      ),
      this.renderUpdateSettings(),
      this.renderAccountSettings(),
    );
  }

  private renderUpdateSettings(): HTMLElement {
    const daemonVersion = this.handshakeInfo?.daemon_version || this.requireSnapshot().version;
    let action: Child;
    if (this.update.available) {
      action = this.button(
        this.update.progress === null
          ? `Install ${this.update.available.version}`
          : `Downloading ${Math.round(this.update.progress * 100)}%`,
        "primary",
        () => void this.installUpdate(),
      );
    } else {
      action = this.button(
        this.update.checking ? "Checking…" : "Check for updates",
        "secondary",
        () => void this.checkForUpdates(),
        "refresh",
      );
    }
    if (action instanceof HTMLButtonElement) action.disabled = this.update.checking;

    return this.settingsGroup(
      "Software updates",
      h(
        "div",
        { className: "version-row" },
        h(
          "div",
          {},
          h("p", { className: "setting-title", text: `Maestral app ${this.appVersion || "…"}` }),
          h("p", { className: "setting-help", text: `Sync service ${daemonVersion || "…"}` }),
          this.update.message ? h("p", { className: "update-message", text: this.update.message }) : null,
        ),
        action,
      ),
    );
  }

  private renderAccountSettings(): HTMLElement {
    const snapshot = this.requireSnapshot();
    const account = snapshot.account;
    const provider = providerLabel(snapshot.provider);
    return this.settingsGroup(
      `${provider} account`,
      h(
        "div",
        { className: "account-setting" },
        h(
          "div",
          {},
          h("p", { className: "setting-title", text: account?.email || "No account linked" }),
          h("p", {
            className: "setting-help",
            text: "Your local files stay in place if you unlink this account.",
          }),
        ),
        h(
          "div",
          { className: "button-group" },
          this.button("Relink", "secondary", () => {
            this.dialogReturnFocus = "relink";
            this.dialogMode = "relink";
            this.render();
          }),
          this.button("Unlink", "danger", () => {
            this.dialogReturnFocus = "unlink";
            this.dialogMode = "unlink";
            this.render();
          }),
        ),
      ),
    );
  }

  private settingsGroup(title: string, ...children: Child[]): HTMLElement {
    return h(
      "section",
      { className: "settings-group" },
      h("h2", { text: title }),
      h("div", { className: "settings-card" }, ...children),
    );
  }

  private toggleSetting(
    title: string,
    help: string,
    value: boolean,
    onChange: (value: boolean) => void,
  ): HTMLElement {
    return h(
      "label",
      { className: "setting-row" },
      h(
        "span",
        {},
        h("span", { className: "setting-title", text: title }),
        h("span", { className: "setting-help", text: help }),
      ),
      h(
        "span",
        { className: "switch" },
        h("input", {
          type: "checkbox",
          role: "switch",
          checked: value,
          onchange: (event: Event) => onChange(checked(event)),
        }),
        h("span", { className: "switch-track", "aria-hidden": "true" }),
      ),
    );
  }

  private selectSetting(
    title: string,
    help: string,
    value: string,
    options: Array<[string, string]>,
    onChange: (value: string) => void,
  ): HTMLElement {
    return h(
      "label",
      { className: "setting-row" },
      h(
        "span",
        {},
        h("span", { className: "setting-title", text: title }),
        h("span", { className: "setting-help", text: help }),
      ),
      h(
        "select",
        { className: "select-input", value, onchange: (event: Event) => onChange(inputValue(event)) },
        ...options.map(([optionValue, label]) =>
          h("option", { value: optionValue, selected: optionValue === value, text: label }),
        ),
      ),
    );
  }

  private numberSetting(
    title: string,
    help: string,
    value: number,
    onChange: (value: number) => void,
  ): HTMLElement {
    return h(
      "label",
      { className: "setting-row" },
      h(
        "span",
        {},
        h("span", { className: "setting-title", text: title }),
        h("span", { className: "setting-help", text: help }),
      ),
      h(
        "span",
        { className: "number-control" },
        h("input", {
          className: "number-input",
          type: "number",
          min: 0,
          step: 0.1,
          value: Number.isInteger(value) ? value : value.toFixed(1),
          "aria-label": `${title} in megabytes per second`,
          onchange: (event: Event) => onChange(Math.max(0, Number(inputValue(event)) || 0)),
        }),
        h("span", { text: "MB/s" }),
      ),
    );
  }

  private renderAccountDialog(mode: Exclude<DialogMode, null>): HTMLDialogElement {
    const relink = mode === "relink";
    const provider = providerLabel(this.requireSnapshot().provider);
    const cancel = () => {
      const returnFocus = this.dialogReturnFocus;
      this.dialogMode = null;
      this.dialogReturnFocus = null;
      this.render();
      window.queueMicrotask(() => {
        const label = returnFocus === "relink" ? "Relink" : returnFocus === "unlink" ? "Unlink" : "";
        [...this.root.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent === label)
          ?.focus();
      });
    };
    const confirmButton = this.button(
      this.busyAction === "unlink" ? "Unlinking…" : relink ? "Unlink and relink" : "Unlink account",
      "danger",
      () => void this.confirmUnlink(relink),
    );
    confirmButton.disabled = this.busyAction !== null;
    return h(
      "dialog",
      {
        className: "dialog-layer",
        "aria-labelledby": "dialog-title",
        oncancel: (event: Event) => {
          event.preventDefault();
          cancel();
        },
        onclick: (event: Event) => {
          if (event.target === event.currentTarget) cancel();
        },
      },
      h(
        "section",
        {
          className: "dialog-card",
        },
        h("div", { className: "dialog-icon" }, icon("alert", 22)),
        h("h2", {
          id: "dialog-title",
          text: relink ? `Relink this ${provider} account?` : `Unlink this ${provider} account?`,
        }),
        h("p", {
          text: relink
            ? `Maestral will stop sync, clear its index, and ask you to connect ${provider} again. Your local files stay in place.`
            : "Maestral will stop sync and clear its index. Your local files stay in place.",
        }),
        h(
          "footer",
          { className: "dialog-actions" },
          this.button("Cancel", "secondary", cancel),
          confirmButton,
        ),
      ),
    ) as HTMLDialogElement;
  }

  private renderFileActionDialog(state: FileActionDialog): HTMLDialogElement {
    const cancel = () => this.closeFileActionDialog();
    const provider = providerLabel(this.requireSnapshot().provider);
    const commonAttributes = {
      className: "dialog-layer",
      "aria-labelledby": "file-action-dialog-title",
      oncancel: (event: Event) => {
        event.preventDefault();
        cancel();
      },
      onclick: (event: Event) => {
        if (event.target === event.currentTarget && this.busyAction === null) cancel();
      },
    };

    if (state.kind === "stop") {
      const multiple = state.request.items.length > 1;
      const confirmButton = this.button(
        this.busyAction === "file-action-stop" ? "Stopping sync…" : "Stop syncing",
        "danger",
        () => void this.confirmStopSyncing(state),
      );
      confirmButton.disabled = this.busyAction !== null;
      return h(
        "dialog",
        commonAttributes,
        h(
          "section",
          { className: "dialog-card file-action-dialog" },
          h("div", { className: "dialog-icon" }, icon("alert", 22)),
          h("h2", {
            id: "file-action-dialog-title",
            text: multiple ? "Stop syncing these items?" : "Stop syncing this item?",
          }),
          h("p", {
            text: multiple
              ? `Maestral will remove the local copies. The items will stay in ${provider}.`
              : `Maestral will remove the local copy. The item will stay in ${provider}.`,
          }),
          this.renderFileActionItems(
            state.request.items.map((item) => ({ item, detail: item.providerPath })),
          ),
          state.error ? h("p", { className: "dialog-error", role: "alert", text: state.error }) : null,
          h(
            "footer",
            { className: "dialog-actions" },
            this.button("Cancel", "secondary", cancel),
            confirmButton,
          ),
        ),
      ) as HTMLDialogElement;
    }

    const missing = state.resolutions.filter((resolution) => !resolution.link);
    const available = state.resolutions.filter(
      (resolution): resolution is LinkResolution & { link: SharedLink } =>
        resolution.link !== null,
    );
    const isShare = state.intent === "share";
    const multiple = state.request.items.length > 1;
    let actionButton: HTMLButtonElement | null = null;
    if (!state.loading && state.error) {
      actionButton = this.button("Try again", "primary", () => void this.retryLinkAction(state));
    } else if (!state.loading) {
      if (isShare) {
        const createsLinks = missing.length > 0;
        const label = createsLinks
          ? this.busyAction === "file-action-links"
            ? "Creating links…"
            : `Create ${missing.length === 1 ? "a public link" : "public links"} and share`
          : this.busyAction === "file-action-links"
            ? "Opening share menu…"
            : "Share links";
        actionButton = this.button(label, "primary", () =>
          void this.completeLinkAction(state, createsLinks));
      } else if (available.length > 0) {
        actionButton = this.button(
          this.busyAction === "file-action-links"
            ? "Copying…"
            : missing.length > 0
              ? "Copy available links"
              : "Copy links",
          "primary",
          () => void this.completeLinkAction(state, false),
        );
      }
    }
    if (actionButton) actionButton.disabled = this.busyAction !== null;

    const heading = isShare
      ? multiple
        ? `Share ${provider} items`
        : `Share a ${provider} item`
      : multiple
        ? `Copy ${provider} links`
        : `Copy a ${provider} link`;
    return h(
      "dialog",
      commonAttributes,
      h(
        "section",
        { className: "dialog-card file-action-dialog" },
        h("div", { className: "dialog-icon link-icon" }, icon("link", 22)),
        h("h2", { id: "file-action-dialog-title", text: heading }),
        h("p", {
          text: isShare
            ? "Maestral uses a direct link for each selected item."
            : "Maestral copies only links made for the exact selected items.",
        }),
        state.loading
          ? h(
              "div",
              { className: "dialog-loading", role: "status" },
              h("span", { className: "spinner spinner-small" }),
              "Checking direct links…",
            )
          : this.renderFileActionItems(
              state.resolutions.map((resolution) => ({
                item: resolution.item,
                detail: resolution.link
                  ? audienceLabel(resolution.link.audience)
                  : "No direct link",
                missing: !resolution.link,
              })),
            ),
        !state.loading && missing.length > 0 && isShare
          ? h(
              "aside",
              { className: "link-audience-note" },
              h("h3", { text: "New link audience: Public" }),
              h("p", {
                text: "Anyone with a new link can view the item. Maestral creates it only after you confirm.",
              }),
            )
          : null,
        !state.loading && missing.length > 0 && !isShare
          ? h("p", {
              className: "dialog-note",
              text: "Maestral did not create a link. Use Share if you want to create a public link.",
            })
          : null,
        state.error ? h("p", { className: "dialog-error", role: "alert", text: state.error }) : null,
        h(
          "footer",
          { className: "dialog-actions" },
          this.button(isShare ? "Cancel" : "Close", "secondary", cancel),
          actionButton,
        ),
      ),
    ) as HTMLDialogElement;
  }

  private renderFileActionItems(
    rows: Array<{ item: FileActionItem; detail: string; missing?: boolean }>,
  ): HTMLElement {
    return h(
      "ul",
      { className: "file-action-items", "aria-label": "Selected items" },
      ...rows.map((row) =>
        h(
          "li",
          {},
          h("span", { className: "file-action-item-icon", "aria-hidden": "true" }, icon("file", 17)),
          h(
            "span",
            { className: "file-action-item-copy" },
            h("span", { className: "file-action-item-name", text: actionItemName(row.item) }),
            h("span", {
              className: `file-action-item-detail${row.missing ? " missing" : ""}`,
              text: row.detail,
            }),
          ),
        ),
      ),
    );
  }

  private renderToast(toast: Toast): HTMLElement {
    return h(
      "div",
      {
        className: `toast ${toast.tone}`,
        role: toast.tone === "error" ? "alert" : "status",
        "aria-live": toast.tone === "error" ? "assertive" : "polite",
      },
      toast.tone === "success" ? icon("check", 18) : toast.tone === "error" ? icon("alert", 18) : null,
      h("span", { text: toast.message }),
    );
  }

  private emptyState(iconName: IconName, title: string, copy: string): HTMLElement {
    return h(
      "div",
      { className: "empty-state" },
      h("div", { className: "empty-icon" }, icon(iconName, 24)),
      h("h2", { text: title }),
      h("p", { text: copy }),
    );
  }

  private button(
    label: string,
    style: "primary" | "secondary" | "quiet" | "danger",
    action: () => void,
    iconName?: IconName,
  ): HTMLButtonElement {
    return h(
      "button",
      { className: `button ${style}`, type: "button", onclick: action },
      iconName ? icon(iconName, 17) : null,
      h("span", { text: label }),
    );
  }

  private fileActionRootId(provider: StorageProvider): string {
    return `${provider}:${this.api.configName}`;
  }

  private syncFileActionRoot(): Promise<void> {
    const snapshot = this.snapshot;
    if (
      this.connection !== "connected" ||
      !snapshot ||
      snapshot.setup_phase !== "complete" ||
      !snapshot.dropbox_path
    ) {
      return this.fileActionRoots.sync(null);
    }
    const rootId = this.fileActionRootId(snapshot.provider);
    return this.fileActionRoots.sync({
      rootId,
      provider: snapshot.provider,
      configName: this.api.configName,
      localPath: snapshot.dropbox_path,
      ignoreSymlinks: snapshot.ignore_symlinks,
    });
  }

  private enqueueFileAction(request: FileActionRequest): void {
    if (
      (request.provider !== "dropbox" && request.provider !== "google_drive") ||
      request.configName !== this.api.configName
    ) return;
    if (this.seenFileActionIds.has(request.requestId)) return;
    if (this.fileActionQueue.length >= 128) {
      void showMainWindow();
      this.showToast("Too many file-manager actions are waiting", "error");
      return;
    }
    this.seenFileActionIds.add(request.requestId);
    if (this.seenFileActionIds.size > 512) {
      const oldest = this.seenFileActionIds.values().next().value;
      if (typeof oldest === "string") this.seenFileActionIds.delete(oldest);
    }
    this.fileActionQueue.push(request);
    if (this.connection === "disconnected") void showMainWindow();
    void this.drainFileActions();
  }

  private async drainFileActions(): Promise<void> {
    if (
      this.processingFileAction ||
      this.fileActionDialog ||
      this.connection !== "connected" ||
      !this.snapshot
    ) {
      return;
    }
    const request = this.fileActionQueue.shift();
    if (!request) return;
    this.processingFileAction = true;
    try {
      if (this.snapshot.setup_phase !== "complete") {
        await showMainWindow();
        this.showToast(
          `Finish ${providerLabel(this.snapshot.provider)} setup before you use file-manager actions`,
          "error",
        );
        return;
      }
      if (request.provider !== this.snapshot.provider) {
        return;
      }
      switch (request.action) {
        case "share":
          await this.prepareLinkAction(request, "share");
          break;
        case "copy_link":
          await this.prepareLinkAction(request, "copy");
          break;
        case "view_on_dropbox": {
          const item = request.items[0]!;
          try {
            const role = dropboxAccountRole(this.snapshot.account?.type ?? "");
            await openExternalUrl(
              dropboxViewUrl(item.providerPath, item.isDirectory, role),
            );
          } catch (error) {
            await showMainWindow();
            this.showToast(
              `Could not open this item on Dropbox.com: ${errorMessage(error)}`,
              "error",
            );
          }
          break;
        }
        case "stop_syncing":
          await showMainWindow();
          this.dialogMode = null;
          this.fileActionDialog = { kind: "stop", request, error: "" };
          this.render();
          break;
        case "choose_folders":
          await this.openChooseFolders(request);
          break;
      }
    } finally {
      this.processingFileAction = false;
      if (!this.fileActionDialog) void this.drainFileActions();
    }
  }

  private async prepareLinkAction(
    request: FileActionRequest,
    intent: "share" | "copy",
  ): Promise<void> {
    const provider = providerLabel(this.requireSnapshot().provider);
    const state: Extract<FileActionDialog, { kind: "links" }> = {
      kind: "links",
      intent,
      request,
      resolutions: [],
      loading: true,
      error: "",
    };
    if (intent === "share") {
      await showMainWindow();
      this.dialogMode = null;
      this.fileActionDialog = state;
      this.render();
    }

    try {
      state.resolutions = await mapWithConcurrency(request.items, 4, async (item) => {
        const links = await this.api.listDirectSharedLinks(item.providerPath);
        return { item, link: usableDirectLink(links, item.providerPath) };
      });
      state.loading = false;

      if (intent === "copy" && state.resolutions.every((resolution) => resolution.link)) {
        const links = state.resolutions.map((resolution) => resolution.link!);
        await copyText(linkText(links));
        const noun = links.length === 1 ? "link" : "links";
        if (this.notificationsGranted) {
          notify(`${provider} ${noun} copied`, `${links.length} ${noun} copied.`);
        }
        this.showToast(`${provider} ${noun} copied`, "success");
        return;
      }
    } catch (error) {
      state.loading = false;
      state.error = errorMessage(error);
    }

    if (intent === "copy") {
      await showMainWindow();
      this.dialogMode = null;
      this.fileActionDialog = state;
    }
    this.render();
  }

  private async completeLinkAction(
    state: Extract<FileActionDialog, { kind: "links" }>,
    createMissing: boolean,
  ): Promise<void> {
    if (this.fileActionDialog !== state || this.busyAction !== null) return;
    this.busyAction = "file-action-links";
    state.error = "";
    this.render();
    try {
      const provider = providerLabel(this.requireSnapshot().provider);
      const resolutions = [...state.resolutions];
      if (createMissing) {
        if (state.intent !== "share") {
          throw new Error(`Copy ${provider} link cannot create a link`);
        }
        for (let index = 0; index < resolutions.length; index += 1) {
          const resolution = resolutions[index]!;
          if (resolution.link) continue;
          const created = await this.api.createPublicSharedLink(resolution.item.providerPath);
          const exact = usableDirectLink([created], resolution.item.providerPath);
          if (!exact) {
            throw new Error(
              `${provider} did not return a direct link for ${resolution.item.providerPath}`,
            );
          }
          resolutions[index] = { ...resolution, link: exact };
          state.resolutions = [...resolutions];
        }
      }

      const links = resolutions.flatMap((resolution) =>
        resolution.link ? [resolution.link] : [],
      );
      if (links.length === 0) throw new Error(`No direct ${provider} links are available`);
      const text = linkText(links);
      if (state.intent === "copy") {
        await copyText(text);
        this.showToast(
          links.length === 1 ? `${provider} link copied` : `${provider} links copied`,
          "success",
        );
      } else {
        const result = await shareText(
          links.length === 1 ? actionItemName(resolutions[0]!.item) : `${provider} items`,
          text,
        );
        if (result === "cancelled") {
          this.showToast("Sharing cancelled", "info");
          return;
        }
        this.showToast(
          result === "copied"
            ? links.length === 1
              ? "Share link copied"
              : "Share links copied"
            : links.length === 1
              ? "Link shared"
              : "Links shared",
          "success",
        );
      }
      this.fileActionDialog = null;
    } catch (error) {
      state.error = errorMessage(error);
    } finally {
      this.busyAction = null;
      this.render();
      if (!this.fileActionDialog) void this.drainFileActions();
    }
  }

  private async retryLinkAction(
    state: Extract<FileActionDialog, { kind: "links" }>,
  ): Promise<void> {
    if (this.fileActionDialog !== state || this.busyAction !== null) return;
    this.busyAction = "file-action-links";
    state.error = "";
    state.loading = true;
    this.render();
    try {
      state.resolutions = await mapWithConcurrency(state.request.items, 4, async (item) => {
        const links = await this.api.listDirectSharedLinks(item.providerPath);
        return { item, link: usableDirectLink(links, item.providerPath) };
      });
    } catch (error) {
      state.error = errorMessage(error);
    } finally {
      state.loading = false;
      this.busyAction = null;
      this.render();
    }
  }

  private async confirmStopSyncing(
    state: Extract<FileActionDialog, { kind: "stop" }>,
  ): Promise<void> {
    if (this.fileActionDialog !== state || this.busyAction !== null) return;
    if (this.selectiveSyncDraft) {
      this.fileActionDialog = null;
      await this.openChooseFolders(
        state.request,
        "Review the current folder draft before you stop sync for these items.",
      );
      return;
    }

    this.busyAction = "file-action-stop";
    state.error = "";
    this.render();
    try {
      await this.refreshSnapshot();
      const snapshot = this.requireSnapshot();
      const statusEntries = await mapWithConcurrency(state.request.items, 4, async (item) => [
        normaliseFileActionPath(item.providerPath),
        await this.api.selectiveSyncStatus(item.providerPath),
      ] as const);
      const statuses = new Map<string, SelectiveSyncStatus>(statusEntries);
      const plan = stopSyncPlan(
        snapshot.selective_sync_mode,
        snapshot.selective_sync_paths,
        state.request.items.map((item) => item.providerPath),
        statuses,
      );
      if (plan.kind === "choose") {
        this.fileActionDialog = null;
        await this.openChooseFolders(state.request, plan.reason);
        return;
      }
      if (plan.kind === "unchanged") {
        this.fileActionDialog = null;
        this.showToast("The selected items do not sync on this computer", "info");
        return;
      }

      await this.api.setSelectiveSync(plan.mode, plan.paths);
      this.selectiveSyncDraft = null;
      await this.refreshSnapshot();
      this.fileActionDialog = null;
      this.showToast(
        state.request.items.length === 1 ? "Item will stop syncing" : "Items will stop syncing",
        "success",
      );
    } catch (error) {
      state.error = errorMessage(error);
    } finally {
      this.busyAction = null;
      this.render();
      if (!this.fileActionDialog) void this.drainFileActions();
    }
  }

  private closeFileActionDialog(): void {
    if (this.busyAction !== null) return;
    this.fileActionDialog = null;
    this.render();
    void this.drainFileActions();
  }

  private async openChooseFolders(request: FileActionRequest, message?: string): Promise<void> {
    this.fileActionDialog = null;
    this.dialogMode = null;
    this.screen = "selective";
    this.selectiveActionItems = request.items;
    await showMainWindow();
    this.render();
    await this.loadRootFolders();
    await this.revealSelectiveTargets(request.items.map((item) => item.providerPath));
    if (message) this.showToast(message, "info");
  }

  private async revealSelectiveTargets(paths: readonly string[]): Promise<void> {
    for (const path of paths) {
      const parts = normaliseFileActionPath(path).split("/").filter(Boolean);
      for (let depth = 1; depth < parts.length; depth += 1) {
        const ancestor = `/${parts.slice(0, depth).join("/")}`;
        const node = findFolderNode(this.folders, ancestor);
        if (node && !node.expanded) await this.toggleFolderExpanded(node);
      }
    }
    window.queueMicrotask(() => {
      const rows = [...this.root.querySelectorAll<HTMLElement>("[data-provider-path]")];
      for (const path of paths) {
        const target = normaliseFileActionPath(path);
        const parts = target.split("/").filter(Boolean);
        for (let depth = parts.length; depth > 0; depth -= 1) {
          const candidate = `/${parts.slice(0, depth).join("/")}`;
          const row = rows.find((item) => item.dataset.providerPath === candidate);
          if (!row) continue;
          row.focus();
          row.scrollIntoView({ block: "center" });
          return;
        }
      }
    });
  }

  private selectStorageProvider(provider: StorageProvider): void {
    if (provider === this.selectedProvider) return;
    this.selectedProvider = provider;
    this.providerSelectionDirty = true;
    this.authCode = "";
    this.authOpened = false;
    this.render();
  }

  private selectRemoteProtection(protection: ProtectionMode): void {
    if (protection === this.selectedProtection) return;
    this.selectedProtection = protection;
    this.protectionSelectionDirty = true;
    this.vaultPathError = "";
    this.render();
  }

  private clearVaultPathError(): void {
    if (!this.vaultPathError) return;
    this.vaultPathError = "";
    const input = this.root.querySelector<HTMLInputElement>("#remote-vault-path");
    input?.classList.remove("invalid");
    input?.setAttribute("aria-invalid", "false");
    const error = this.root.querySelector<HTMLElement>("#remote-vault-error");
    if (error) error.textContent = "";
  }

  private selectVaultSetupMode(mode: VaultSetupMode): void {
    if (mode === this.vaultSetupMode) return;
    this.vaultSetupMode = mode;
    this.vaultPassword = "";
    this.vaultPasswordConfirmation = "";
    this.vaultPasswordError = "";
    this.render();
    window.queueMicrotask(() =>
      this.root.querySelector<HTMLInputElement>("#vault-password")?.focus(),
    );
  }

  private selectedRemoteProtection(): RemoteProtection | null {
    if (this.selectedProtection === "standard") return { mode: "standard" };
    const vaultPath = this.remoteVaultPath.trim();
    if (!validRemoteVaultPath(vaultPath)) {
      this.vaultPathError =
        "Enter an absolute remote path, such as /Maestral Vault. Do not use the account root.";
      this.render();
      window.queueMicrotask(() =>
        this.root.querySelector<HTMLInputElement>("#remote-vault-path")?.focus(),
      );
      return null;
    }
    this.remoteVaultPath = vaultPath;
    return { mode: "cryptomator", vaultPath };
  }

  private async openDropboxAuth(): Promise<void> {
    const protection = this.selectedRemoteProtection();
    if (!protection) return;
    await this.perform("auth-url", async () => {
      await openProviderAuth(this.api, "dropbox", protection, async (url) => {
        await openExternalUrl(url);
        this.authOpened = true;
        this.render();
      });
    });
  }

  private async linkAccount(): Promise<void> {
    const provider = this.selectedProvider;
    const label = providerLabel(provider);
    if (providerUsesAuthCode(provider) && !this.authCode) {
      this.showToast("Paste the authorisation code from Dropbox", "error");
      return;
    }
    const protection = this.selectedRemoteProtection();
    if (!protection) return;
    await this.perform("link", async () => {
      const result = await linkProviderAccount(
        this.api,
        provider,
        protection,
        this.authCode,
        this.allowPlaintextKeyring,
        async (url) => {
          await openExternalUrl(url);
          this.authOpened = true;
          this.render();
        },
      );
      if (result === 1) throw new Error(`${label} did not accept the authorisation`);
      if (result === 2) throw new Error(`${label} could not be reached`);
      await this.refreshSnapshot();
    });
  }

  private clearVaultPasswordError(): void {
    if (!this.vaultPasswordError) return;
    this.vaultPasswordError = "";
    this.root.querySelectorAll<HTMLInputElement>(".password-fields input").forEach((input) => {
      input.classList.remove("invalid");
      input.setAttribute("aria-invalid", "false");
    });
    const error = this.root.querySelector<HTMLElement>("#vault-password-error");
    if (error) error.textContent = "";
  }

  private async finishVaultProtection(): Promise<void> {
    const password = this.vaultPassword;
    const error = validateVaultPassword(
      this.vaultSetupMode,
      password,
      this.vaultPasswordConfirmation,
    );
    if (error) {
      this.vaultPasswordError = error;
      this.render();
      window.queueMicrotask(() =>
        this.root.querySelector<HTMLInputElement>("#vault-password")?.focus(),
      );
      return;
    }

    const mode = this.vaultSetupMode;
    this.vaultPassword = "";
    this.vaultPasswordConfirmation = "";
    await this.perform("vault", () =>
      mode === "create"
        ? this.api.initialiseEncryptedVault(password)
        : this.api.attachEncryptedVault(password),
    );
  }

  private async pickLocalFolder(): Promise<void> {
    const selected = await chooseFolder(this.selectedLocalPath || undefined);
    if (selected) {
      this.selectedLocalPath = selected;
      this.localPathError = "";
      this.confirmedSeparateFolder = false;
      this.render();
    }
  }

  private async createLocalFolder(): Promise<void> {
    const path = this.selectedLocalPath.trim();
    if (!path) {
      this.localPathError = "Choose a local folder.";
      this.render();
      return;
    }
    const provider = this.requireSnapshot().provider;
    if (provider === "dropbox" && looksLikeOfficialDropboxFolder(path)) {
      this.localPathError = `Choose a folder that the official ${providerLabel(provider)} app does not use.`;
      this.render();
      return;
    }
    await this.perform("folder", async () => {
      await this.api.setSyncMode(this.selectedSyncMode);
      await this.api.createDropboxDirectory(path);
      await this.refreshSnapshot();
      if (this.selectedSyncMode === "mirror") await this.loadRootFolders(true);
    });
  }

  private async finishSetup(): Promise<void> {
    const draft = this.selectiveSyncDraft;
    const started = await this.perform(
      "start-sync",
      async () => {
        if (this.requireSnapshot().sync_mode === "mirror" && draft) {
          await this.api.setSelectiveSync(draft.mode, draft.paths);
        }
        await this.api.startSync();
      },
      "Sync started",
    );
    if (started && this.selectiveSyncDraft === draft) {
      this.selectiveSyncDraft = null;
      this.render();
    }
  }

  private async toggleSync(): Promise<void> {
    const snapshot = this.requireSnapshot();
    await this.perform(
      "toggle-sync",
      () => (snapshot.paused ? this.api.startSync() : this.api.stopSync()),
      snapshot.paused ? "Sync resumed" : "Sync paused",
    );
  }

  private async retryDropboxRoot(): Promise<void> {
    await this.perform(
      "retry-root",
      () => retryConfiguredRoot(this.api),
      "Sync restarted",
    );
  }

  private async loadRootFolders(force = false): Promise<void> {
    if ((this.foldersLoading || this.folders.length > 0) && !force) return;
    this.foldersLoading = true;
    this.folderError = "";
    this.render();
    try {
      const folders = await this.api.listFolders("/");
      this.folders = folders
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(createFolderNode);
    } catch (error) {
      this.folderError = errorMessage(error);
    } finally {
      this.foldersLoading = false;
      this.render();
    }
  }

  private async toggleFolderExpanded(node: FolderTreeNode): Promise<void> {
    if (node.expanded) {
      this.folders = replaceNode(this.folders, node.path_lower, (current) => ({
        ...current,
        expanded: false,
      }));
      this.render();
      return;
    }
    if (node.children !== null) {
      this.folders = replaceNode(this.folders, node.path_lower, (current) => ({
        ...current,
        expanded: true,
      }));
      this.render();
      return;
    }

    this.folders = replaceNode(this.folders, node.path_lower, (current) => ({
      ...current,
      expanded: true,
      loading: true,
    }));
    this.render();
    try {
      const folders = await this.api.listFolders(node.path_display);
      this.folders = replaceNode(this.folders, node.path_lower, (current) => ({
        ...current,
        children: folders.sort((a, b) => a.name.localeCompare(b.name)).map(createFolderNode),
        loading: false,
      }));
    } catch (error) {
      this.folders = replaceNode(this.folders, node.path_lower, (current) => ({
        ...current,
        expanded: false,
        loading: false,
      }));
      this.showToast(errorMessage(error), "error");
    }
    this.render();
  }

  private currentSelectiveSync(): SelectiveSyncDraft {
    if (this.selectiveSyncDraft) return this.selectiveSyncDraft;
    const snapshot = this.requireSnapshot();
    return {
      mode: snapshot.selective_sync_mode,
      paths: canonicalSelectionPaths(snapshot.selective_sync_paths),
    };
  }

  private hasSelectiveSyncChanges(): boolean {
    return this.selectiveSyncDraft !== null;
  }

  private setSelectiveSyncDraft(mode: SelectiveSyncMode, paths: readonly string[]): void {
    const snapshot = this.requireSnapshot();
    const canonical = canonicalSelectionPaths(paths);
    this.selectiveSyncDraft =
      mode === snapshot.selective_sync_mode && samePaths(canonical, snapshot.selective_sync_paths)
        ? null
        : { mode, paths: canonical };
    this.render();
  }

  private changeSelectiveMode(mode: SelectiveSyncMode): void {
    const snapshot = this.requireSnapshot();
    if (mode === this.currentSelectiveSync().mode) return;
    this.setSelectiveSyncDraft(
      mode,
      mode === snapshot.selective_sync_mode ? snapshot.selective_sync_paths : [],
    );
    this.root
      .querySelector<HTMLInputElement>(
        `input[name="selective-sync-mode"][value="${mode}"]`,
      )
      ?.focus();
  }

  private toggleFolder(path: string, shouldSync: boolean): void {
    const selection = this.currentSelectiveSync();
    if (selectionIsInherited(path, selection.paths)) return;
    this.setSelectiveSyncDraft(
      selection.mode,
      setPathSync(selection.mode, selection.paths, path, shouldSync),
    );
  }

  private async applySelectiveSync(): Promise<void> {
    const draft = this.selectiveSyncDraft;
    if (!draft) return;
    const applied = await this.perform(
      "selective-sync",
      () => this.api.setSelectiveSync(draft.mode, draft.paths),
      "Selective sync updated",
    );
    if (applied && this.selectiveSyncDraft === draft) {
      this.selectiveSyncDraft = null;
      this.render();
    }
  }

  private async changeSymlinkPolicy(ignore: boolean): Promise<void> {
    await this.setDaemonProperty(
      "ignore_symlinks",
      ignore,
      ignore ? "Symbolic links will stay unchanged" : "Symbolic links will show a sync issue",
    );
  }

  private async changeAutostart(enabled: boolean): Promise<void> {
    const previous = this.autostart;
    this.autostart = enabled;
    this.render();
    try {
      await setAutostart(enabled);
      this.showToast(enabled ? "Maestral will start when you sign in" : "Start at sign-in turned off", "success");
    } catch (error) {
      this.autostart = previous;
      this.render();
      this.showToast(errorMessage(error), "error");
    }
  }

  private async changeTrayIconTheme(theme: TrayIconTheme): Promise<void> {
    const previous = this.trayIconTheme;
    this.trayIconTheme = theme;
    this.render();
    try {
      await setTrayIconTheme(theme);
      if (!this.storeTrayIconTheme(theme)) {
        throw new Error("Maestral could not save the tray icon setting");
      }
      this.showToast("Tray icon updated", "success");
    } catch (error) {
      this.trayIconTheme = previous;
      this.storeTrayIconTheme(previous);
      void setTrayIconTheme(previous).catch(() => undefined);
      this.render();
      this.showToast(errorMessage(error), "error");
    }
  }

  private storeTrayIconTheme(theme: TrayIconTheme): boolean {
    try {
      return writeTrayIconTheme(window.localStorage, theme);
    } catch {
      return false;
    }
  }

  private async changeNotifications(enabled: boolean): Promise<void> {
    let granted = this.notificationsGranted;
    if (enabled && !granted) granted = await requestNotificationPermission();
    this.notificationsGranted = granted;
    if (enabled && !granted) {
      this.showToast("Notification permission was not granted", "error");
      this.render();
      return;
    }
    await this.setDaemonProperty("notification_level", enabled ? 15 : 100, enabled ? "Notifications on" : "Notifications off");
  }

  private async changeNotificationLevel(level: number): Promise<void> {
    if (level < 100 && !this.notificationsGranted) {
      this.notificationsGranted = await requestNotificationPermission();
      if (!this.notificationsGranted) {
        this.showToast("Notification permission was not granted", "error");
        this.render();
        return;
      }
    }
    await this.setDaemonProperty("notification_level", level, "Notification setting saved");
  }

  private async setBandwidth(
    property: "bandwidth_limit_down" | "bandwidth_limit_up",
    megabytesPerSecond: number,
  ): Promise<void> {
    await this.setDaemonProperty(property, Math.round(megabytesPerSecond * 1_000_000), "Bandwidth limit saved");
  }

  private async setDaemonProperty(
    name: WritableProperty,
    value: unknown,
    success: string,
  ): Promise<void> {
    await this.perform(`set-${name}`, () => this.api.setProperty(name, value), success);
  }

  private async checkForUpdates(): Promise<void> {
    this.update = { checking: true, available: null, progress: null, message: null };
    this.render();
    try {
      const available = await checkAppUpdate();
      this.update = {
        checking: false,
        available,
        progress: null,
        message: available ? `Version ${available.version} is ready.` : "Maestral is up to date.",
      };
    } catch (error) {
      this.update = {
        checking: false,
        available: null,
        progress: null,
        message: `Could not check for updates: ${errorMessage(error)}`,
      };
    }
    this.render();
  }

  private async installUpdate(): Promise<void> {
    try {
      await installAppUpdate(this.api.configName, (downloaded, total) => {
        this.update.progress = total && total > 0 ? downloaded / total : 0;
        this.render();
      });
    } catch (error) {
      this.update.progress = null;
      this.showToast(errorMessage(error), "error");
    }
  }

  private async confirmUnlink(relink: boolean): Promise<void> {
    const provider = providerLabel(this.requireSnapshot().provider);
    await this.perform("unlink", async () => {
      await this.api.unlink();
      this.dialogMode = null;
      this.authCode = "";
      this.authOpened = false;
      this.selectedProtection = "standard";
      this.protectionSelectionDirty = false;
      this.remoteVaultPath = DEFAULT_REMOTE_VAULT_PATH;
      this.vaultPathError = "";
      this.vaultSetupMode = "create";
      this.vaultPassword = "";
      this.vaultPasswordConfirmation = "";
      this.vaultPasswordError = "";
      this.folders = [];
      this.selectiveSyncDraft = null;
      await this.refreshSnapshot();
      if (!relink) this.showToast(`${provider} account unlinked`, "success");
    });
  }

  private async handleTrayAction(action: string): Promise<void> {
    const snapshot = this.snapshot;
    if (!snapshot) return;
    switch (action) {
      case "toggle-sync":
        await this.toggleSync();
        break;
      case "snooze-notifications":
        await this.setDaemonProperty("notification_snooze", 30, "Notifications snoozed for 30 minutes");
        break;
      case "resume-notifications":
        await this.setDaemonProperty("notification_snooze", 0, "Notifications resumed");
        break;
      case "open-folder":
        await revealPath(snapshot.dropbox_path);
        break;
      case "website":
        await openExternalUrl("https://getmaestral.com");
        break;
    }
  }

  private async syncTray(): Promise<void> {
    if (!this.snapshot) return;
    const status = statusPresentation(this.snapshot);
    const recentChanges = [...this.snapshot.activity]
      .sort((a, b) => eventTime(b) - eventTime(a))
      .slice(0, 5)
      .map((event) => {
        const verb = event.direction === "up" ? "Uploaded" : "Downloaded";
        return `${verb} ${basename(event.dbx_path)} (${formatRelativeTime(eventTime(event))})`;
      });
    const usage = this.snapshot.space_usage?.allocated
      ? `${formatBytes(this.snapshot.space_usage.used, "0 B")} of ${formatBytes(this.snapshot.space_usage.allocated, "0 B")} used`
      : null;
    await this.api
      .updateTray({
        configName: this.api.configName,
        status: `${status.label} · ${status.detail.replace(/\.$/, "")}`,
        account: this.snapshot.account?.email ?? null,
        usage,
        recentChanges,
        paused: this.snapshot.paused,
        daemonAvailable: true,
        canOpenFolder: Boolean(this.snapshot.dropbox_path),
        notificationsSnoozed: this.snapshot.notification_snooze > 0,
      })
      .catch(() => undefined);
  }

  private async perform(action: string, task: () => Promise<void>, success?: string): Promise<boolean> {
    if (this.busyAction) return false;
    this.busyAction = action;
    this.render();
    try {
      await task();
      if (success) this.showToast(success, "success");
      await this.refreshSnapshot();
      return true;
    } catch (error) {
      this.showToast(errorMessage(error), "error");
      return false;
    } finally {
      this.busyAction = null;
      this.render();
    }
  }

  private showToast(message: string, tone: ToastTone): void {
    this.toast = { message, tone };
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toast = null;
      this.toastTimer = null;
      this.render();
    }, tone === "error" ? 6000 : 3500);
    this.render();
  }

  private requireSnapshot(): AppSnapshot {
    if (!this.snapshot) throw new Error("The daemon snapshot is not available");
    return this.snapshot;
  }
}

function audienceLabel(audience: SharedLink["audience"]): string {
  switch (audience) {
    case "public":
      return "Public direct link";
    case "team":
      return "Team direct link";
    case "no_one":
      return "Existing-access direct link";
    default:
      return "Direct link";
  }
}

function normaliseFileActionPath(path: string): string {
  return path.toLowerCase().replace(/\/+$/, "") || "/";
}

function findFolderNode(nodes: readonly FolderTreeNode[], path: string): FolderTreeNode | null {
  const target = normaliseFileActionPath(path);
  for (const node of nodes) {
    if (node.path_lower === target) return node;
    if (node.children) {
      const child = findFolderNode(node.children, target);
      if (child) return child;
    }
  }
  return null;
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), values.length) },
    async () => {
      while (next < values.length) {
        const index = next;
        next += 1;
        results[index] = await mapper(values[index]!);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

function statusPresentation(snapshot: AppSnapshot): {
  label: string;
  detail: string;
  tone: "good" | "working" | "warning" | "bad";
  icon: Child;
} {
  if (snapshot.fatal_errors.length > 0) {
    return {
      label: "Sync stopped",
      detail: snapshot.fatal_errors[0]?.message || "Open Sync issues for details.",
      tone: "bad",
      icon: icon("alert", 26),
    };
  }
  if (snapshot.paused) {
    return { label: "Sync paused", detail: "Your files will not change until you resume sync.", tone: "warning", icon: icon("pause", 24) };
  }
  if (!snapshot.connected) {
    return {
      label: `${providerLabel(snapshot.provider)} is offline`,
      detail: "Maestral will try again when the connection returns.",
      tone: "warning",
      icon: icon("refresh", 24),
    };
  }
  const active = deriveActiveSync(snapshot.activity);
  if (active.itemCount > 0 || /sync|upload|download/i.test(snapshot.status)) {
    const noun = active.itemCount === 1 ? "item" : "items";
    return {
      label: snapshot.status,
      detail: `${active.itemCount} ${noun} · ${formatBytes(active.remainingBytes, "0 B")} remaining.`,
      tone: "working",
      icon: h("span", { className: "spinner spinner-status" }),
    };
  }
  const latest = latestCompletedSyncTime(snapshot.activity);
  return {
    label: "Up to date",
    detail: latest ? `Last synced ${formatRelativeTime(latest).toLowerCase()}.` : "No completed sync yet.",
    tone: "good",
    icon: icon("check", 27),
  };
}

function eventIdentity(event: SyncEvent): string {
  return event.id == null ? `${event.direction}:${event.dbx_path}:${event.sync_time}` : String(event.id);
}

function allIssues(snapshot: AppSnapshot): SyncIssue[] {
  return [...snapshot.fatal_errors, ...snapshot.sync_errors];
}

function issueIdentity(issue: SyncIssue): string {
  return `${issue.fatal}:${issue.error_type}:${issue.title}:${issue.message}:${issue.dbx_path ?? ""}:${issue.local_path ?? ""}`;
}

function eventTime(event: SyncEvent): number {
  return event.change_time || event.sync_time;
}

function inputValue(event: Event): string {
  return (event.currentTarget as HTMLInputElement | HTMLSelectElement).value;
}

function checked(event: Event): boolean {
  return (event.currentTarget as HTMLInputElement).checked;
}

function samePaths(left: readonly string[], right: readonly string[]): boolean {
  const leftCanonical = canonicalSelectionPaths(left);
  const rightCanonical = canonicalSelectionPaths(right);
  return (
    leftCanonical.length === rightCanonical.length &&
    leftCanonical.every((path, index) => path === rightCanonical[index])
  );
}

function initials(value: string): string {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  return (parts.length > 1 ? `${parts[0]?.[0]}${parts.at(-1)?.[0]}` : parts[0]?.slice(0, 2) || "M").toUpperCase();
}

function capitalise(value: string): string {
  return value ? `${value[0]?.toUpperCase()}${value.slice(1)}` : "Working";
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "An unknown error occurred";
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}
