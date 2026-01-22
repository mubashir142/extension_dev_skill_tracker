// src/extension.ts
import * as vscode from "vscode";

type EventRecord = {
  timestamp: number;
  type: string;
  detail?: any;
};

class Tracker {
  private disposables: vscode.Disposable[] = [];
  private statusBar: vscode.StatusBarItem;
  private running = false;
  private startTime = 0;
  private lastActivity = 0;
  private keystrokeCount = 0;
  private events: EventRecord[] = [];
  private idleThresholdMs = 60_000; // 60s -> consider idle after 60s of no activity
  private updateTimer?: NodeJS.Timeout;
  private fileStats: Record<
    string,
    { keystrokes: number; activeTimeMs: number; lastActive: number }
  > = {};

  constructor(private context: vscode.ExtensionContext) {
    this.statusBar = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Left,
      100
    );
    this.statusBar.command = "devskill-tracker.stopTracking";
    this.statusBar.show();
    this.loadState();
    this.updateStatusBar();
  }

  public start() {
    if (this.running) {
      vscode.window.showInformationMessage(
        "DevSkill-Tracker is already running."
      );
      return;
    }
    this.running = true;
    this.startTime = Date.now();
    this.lastActivity = Date.now();
    this.keystrokeCount = 0;
    this.events.push({ timestamp: Date.now(), type: "start" });
    this.registerListeners();
    this.updateTimer = setInterval(() => this.tick(), 1000);
    this.updateStatusBar();
    vscode.window.showInformationMessage("DevSkill-Tracker: started tracking.");
    this.saveState();
  }

  public stop() {
    if (!this.running) {
      vscode.window.showInformationMessage("DevSkill-Tracker is not running.");
      return;
    }
    this.running = false;
    this.events.push({
      timestamp: Date.now(),
      type: "stop",
      detail: { keystrokeCount: this.keystrokeCount },
    });
    this.disposeListeners();
    if (this.updateTimer) {
      clearInterval(this.updateTimer);
      this.updateTimer = undefined;
    }
    this.updateStatusBar();
    vscode.window.showInformationMessage("DevSkill-Tracker: stopped tracking.");
    this.saveState();
  }

  public showData() {
    const channel = vscode.window.createOutputChannel("DevSkill-Tracker Data");
    channel.clear();

    channel.appendLine("=== Events ===");
    channel.appendLine(JSON.stringify(this.events, null, 2));

    channel.appendLine("\n=== Per File Stats ===");
    channel.appendLine(JSON.stringify(this.fileStats, null, 2));

    channel.show(true);
  }

  private registerListeners() {
    // keystrokes and text changes
    const textChange = vscode.workspace.onDidChangeTextDocument((e) => {
      if (!this.running) {
        return;
      }

      let added = 0;
      for (const change of e.contentChanges) {
        added += change.text.length;
      }

      if (added > 0) {
        const file = e.document.uri.fsPath;

        // Ensure file entry exists
        if (!this.fileStats[file]) {
          this.fileStats[file] = {
            keystrokes: 0,
            activeTimeMs: 0,
            lastActive: Date.now(),
          };
        }

        // Update file keystroke count
        this.fileStats[file].keystrokes += added;

        // Update active time for this file (exclude idle)
        const now = Date.now();
        const elapsed = now - this.fileStats[file].lastActive;
        if (elapsed < this.idleThresholdMs) {
          this.fileStats[file].activeTimeMs += elapsed;
        }

        this.fileStats[file].lastActive = now;

        // Log event
        this.events.push({
          timestamp: now,
          type: "keystroke",
          detail: { file, added },
        });

        this.keystrokeCount += added;
        this.markActivity();
      }
    });

    // file / editor switches
    const editorChange = vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (!this.running) {
        return;
      }
      const file = editor?.document?.uri?.fsPath ?? null;
      this.events.push({
        timestamp: Date.now(),
        type: "editorChange",
        detail: { file },
      });
      this.markActivity();
    });

    // open/close documents
    const openDoc = vscode.workspace.onDidOpenTextDocument((doc) => {
      if (!this.running) {
        return;
      }
      this.events.push({
        timestamp: Date.now(),
        type: "openDocument",
        detail: { file: doc.uri.fsPath },
      });
      this.markActivity();
    });
    const closeDoc = vscode.workspace.onDidCloseTextDocument((doc) => {
      if (!this.running) {
        return;
      }
      this.events.push({
        timestamp: Date.now(),
        type: "closeDocument",
        detail: { file: doc.uri.fsPath },
      });
      this.markActivity();
    });

    // window focus (used to detect when user switches away)
    const windowState = vscode.window.onDidChangeWindowState((state) => {
      if (!this.running) {
        return;
      }
      this.events.push({
        timestamp: Date.now(),
        type: "windowState",
        detail: { focused: state.focused },
      });
      // do not markActivity when lost focus; but mark if focused
      if (state.focused) {
        this.markActivity();
      }
    });

    this.disposables.push(
      textChange,
      editorChange,
      openDoc,
      closeDoc,
      windowState
    );
  }

  private disposeListeners() {
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables = [];
  }

  private tick() {
    const now = Date.now();
    const idleMs = now - this.lastActivity;
    // update status bar text with elapsed time and idle hint
    this.updateStatusBar();
    // if idle for longer than threshold, push an idle event (only once per idle period)
    if (idleMs > this.idleThresholdMs) {
      const last = this.events[this.events.length - 1];
      if (!last || last.type !== "idle") {
        this.events.push({ timestamp: now, type: "idle", detail: { idleMs } });
        this.saveState(); // persist periodically when new event added
      }
    }
  }

  private markActivity() {
    this.lastActivity = Date.now();
    // if last event was idle, log resume
    const last = this.events[this.events.length - 1];
    if (last && last.type === "idle") {
      this.events.push({ timestamp: Date.now(), type: "resume" });
    }
    this.saveState();
  }

  private updateStatusBar() {
    if (!this.running) {
      this.statusBar.text = `$(circle-slash) DevSkill: Stopped`;
      this.statusBar.tooltip = `DevSkill-Tracker is stopped. Use 'Start Tracking' command.`;
      return;
    }
    const elapsedMs = Date.now() - this.startTime;
    const sec = Math.floor(elapsedMs / 1000) % 60;
    const min = Math.floor(elapsedMs / 60000);
    const idleMs = Date.now() - this.lastActivity;
    const idleSuffix = idleMs > this.idleThresholdMs ? " (Idle)" : "";
    this.statusBar.text = `$(pulse) DevSkill: ${min}m ${sec}s${idleSuffix}`;
    this.statusBar.tooltip = `Running — Keystrokes: ${
      this.keystrokeCount
    }\nLast activity: ${new Date(this.lastActivity).toLocaleTimeString()}`;
  }

  private saveState() {
    // Persist events array (be mindful of size for real app)
    try {
      this.context.globalState.update("devskill-tracker.events", this.events);
      // Also persist per-file stats so metrics survive reloads
      this.context.globalState.update(
        "devskill-tracker.fileStats",
        this.fileStats
      );
    } catch (err) {
      console.error("Failed saving DevSkill-Tracker state", err);
    }
  }

  private loadState() {
    const saved = this.context.globalState.get<EventRecord[]>(
      "devskill-tracker.events"
    );
    if (Array.isArray(saved)) {
      this.events = saved;
    }
    const savedStats = this.context.globalState.get<Record<string, any>>(
      "devskill-tracker.fileStats"
    );
    if (savedStats) {
      this.fileStats = savedStats as Record<
        string,
        { keystrokes: number; activeTimeMs: number; lastActive: number }
      >;
    }
  }

  public dispose() {
    this.disposeListeners();
    this.statusBar.dispose();
    if (this.updateTimer) {
      clearInterval(this.updateTimer);
      this.updateTimer = undefined;
    }
    // If still running, mark stopped and persist final state
    if (this.running) {
      this.running = false;
      this.events.push({
        timestamp: Date.now(),
        type: "stop",
        detail: { keystrokeCount: this.keystrokeCount },
      });
    }
    this.saveState();
  }
}

let tracker: Tracker | undefined;

export function activate(context: vscode.ExtensionContext) {
  console.log("DevSkill-Tracker: activating");

  tracker = new Tracker(context);
  context.subscriptions.push(tracker);

  const startCmd = vscode.commands.registerCommand(
    "devskill-tracker.startTracking",
    () => {
      tracker?.start();
    }
  );

  const stopCmd = vscode.commands.registerCommand(
    "devskill-tracker.stopTracking",
    () => {
      tracker?.stop();
    }
  );

  const showCmd = vscode.commands.registerCommand(
    "devskill-tracker.showData",
    () => {
      tracker?.showData();
    }
  );

  context.subscriptions.push(startCmd, stopCmd, showCmd);

  console.log("DevSkill-Tracker: commands registered");
}

export function deactivate() {
  console.log("DevSkill-Tracker: deactivating");
  tracker?.dispose();
}
