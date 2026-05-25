import * as vscode from "vscode";
import { exec } from "child_process";
import { GutTerminal } from "./gut-terminal";
import * as utils from "./utils";

// Output channel for debugging the test controller
const log = vscode.window.createOutputChannel("GUT Tests");

/**
 * Parsed representation of a single test item: a file, an inner class, or a
 * test method.  The `id` format mirrors what GUT's command line expects so we
 * can reconstruct CLI options directly from it.
 *
 * id formats:
 *   file          →  <fsPath>
 *   inner class   →  <fsPath>::<ClassName>
 *   method        →  <fsPath>::<ClassName>::<test_name>   (class method)
 *   method        →  <fsPath>::::<test_name>              (top-level method)
 */

export class GutVSCodePanel {
    private controller: vscode.TestController;
    private gutTerminal: GutTerminal;

    constructor(context: vscode.ExtensionContext) {
        this.gutTerminal = new GutTerminal("GutTests");

        this.controller = vscode.tests.createTestController(
            "gutExtensionTests",
            "GUT Tests",
        );
        context.subscriptions.push(this.controller);

        // Run profile — executes tests via the same GutTerminal used by existing commands
        this.controller.createRunProfile(
            "Run Tests",
            vscode.TestRunProfileKind.Run,
            (request, token) => this.runHandler(request, token),
            true,
        );

        this.setupFileWatcher(context);
    }

    // -------------------------------------------------------------------------
    // File discovery & watching
    // -------------------------------------------------------------------------

    private setupFileWatcher(context: vscode.ExtensionContext) {
        if (!vscode.workspace.workspaceFolders) {
            log.appendLine("⚠️  No workspace folder open.");
            return;
        }

        vscode.workspace.workspaceFolders.forEach((folder) => {
            const pattern = new vscode.RelativePattern(folder, "**/test_*.gd");
            const watcher = vscode.workspace.createFileSystemWatcher(pattern);
            context.subscriptions.push(watcher);

            // Initial sweep
            vscode.workspace.findFiles(pattern).then((uris) => {
                log.appendLine(`🔍 Found ${uris.length} test file(s) on startup.`);
                uris.forEach((uri) => this.parseTestFile(uri));
            });

            watcher.onDidCreate((uri) => this.parseTestFile(uri));
            watcher.onDidChange((uri) => this.parseTestFile(uri));
            watcher.onDidDelete((uri) => {
                log.appendLine(`🗑️  Deleted: ${uri.fsPath}`);
                this.controller.items.delete(uri.fsPath);
            });
        });
    }

    // -------------------------------------------------------------------------
    // Parsing
    // -------------------------------------------------------------------------

    /**
     * Parses a test_*.gd file and registers its test items in the controller.
     * Supports:
     *   - Top-level test methods:   func test_foo():
     *   - Inner classes:            class TestFoo:
     *   - Inner class methods:      (indented) func test_bar():
     */
    private async parseTestFile(uri: vscode.Uri) {
        try {
            const document = await vscode.workspace.openTextDocument(uri);
            const fsPath = uri.fsPath;

            const fileItem = this.controller.createTestItem(
                fsPath,
                uri.path.split("/").pop()!,
                uri,
            );
            this.controller.items.add(fileItem);
            fileItem.children.replace([]); // clear stale children on re-parse

            let currentClassItem: vscode.TestItem | null = null;
            let currentClassName: string | null = null;

            for (let i = 0; i < document.lineCount; i++) {
                const line = document.lineAt(i);
                const text = line.text;

                // Inner class declaration  (not indented / minimal indent)
                const classMatch = /^class\s+(\w+)/.exec(text);
                if (classMatch) {
                    currentClassName = classMatch[1];
                    const classId = `${fsPath}::${currentClassName}`;
                    currentClassItem = this.controller.createTestItem(
                        classId,
                        currentClassName,
                        uri,
                    );
                    currentClassItem.range = new vscode.Range(i, 0, i, text.length);
                    fileItem.children.add(currentClassItem);
                    continue;
                }

                // Method declaration
                const methodMatch = /^(\s*)func\s+(test_\w+)\s*\(/.exec(text);
                if (methodMatch) {
                    const indent = methodMatch[1].length;
                    const testName = methodMatch[2];

                    if (indent === 0) {
                        // Top-level method — child of file
                        currentClassItem = null;
                        currentClassName = null;
                        const methodId = `${fsPath}::::${testName}`;
                        const methodItem = this.controller.createTestItem(
                            methodId,
                            testName,
                            uri,
                        );
                        methodItem.range = new vscode.Range(i, 0, i, text.length);
                        fileItem.children.add(methodItem);
                    } else if (currentClassItem && currentClassName) {
                        // Indented method — child of current class
                        const methodId = `${fsPath}::${currentClassName}::${testName}`;
                        const methodItem = this.controller.createTestItem(
                            methodId,
                            testName,
                            uri,
                        );
                        methodItem.range = new vscode.Range(i, 0, i, text.length);
                        currentClassItem.children.add(methodItem);
                    }
                }
            }

            log.appendLine(`✅ Parsed: ${fsPath} (${fileItem.children.size} top-level items)`);
        } catch (err) {
            log.appendLine(`❌ Parse error for ${uri.fsPath}: ${err}`);
        }
    }

    // -------------------------------------------------------------------------
    // Running
    // -------------------------------------------------------------------------

    private async runHandler(
        request: vscode.TestRunRequest,
        token: vscode.CancellationToken,
    ) {
        const run = this.controller.createTestRun(request);

        // Save all unsaved files first
        await vscode.workspace.saveAll();

        const queue: vscode.TestItem[] = [];
        if (request.include) {
            request.include.forEach((item) => queue.push(item));
        } else {
            this.controller.items.forEach((item) => queue.push(item));
        }

        log.appendLine(`🏃 Running ${queue.length} target(s).`);

        for (const item of queue) {
            if (token.isCancellationRequested) {
                log.appendLine("🛑 Cancelled.");
                break;
            }

            // Mark the item and all descendants as "started"
            this.markStarted(run, item);

            try {
                await this.runItem(item, run);
            } catch (err) {
                log.appendLine(`❌ Crash for ${item.label}: ${err}`);
                run.failed(item, new vscode.TestMessage(`Execution crashed:\n${err}`));
            }
        }

        run.end();
        log.appendLine("🏁 Done.");
    }

    private markStarted(run: vscode.TestRun, item: vscode.TestItem) {
        run.started(item);
        item.children.forEach((child) => this.markStarted(run, child));
    }

    /**
     * Builds the GUT CLI command from the test item's id and runs it.
     *
     * id schema:
     *   <fsPath>                          → run all tests in file
     *   <fsPath>::<ClassName>             → run all tests in inner class
     *   <fsPath>::<ClassName>::<method>   → run specific inner-class method
     *   <fsPath>::::<method>              → run specific top-level method
     */
    private runItem(item: vscode.TestItem, run: vscode.TestRun): Promise<void> {
        return new Promise(async (resolve) => {
            const parts = item.id.split("::");
            const fsPath = parts[0];
            const secondPart = parts[1] ?? "";
            const thirdPart = parts[2] ?? "";

            const isInnerClass = secondPart !== "" && secondPart !== "";
            const isTopLevelMethod = secondPart === "" && thirdPart !== "";

            // Determine class name and method name
            let innerClassName: string | undefined;
            let testMethodName: string | undefined;

            if (parts.length === 3) {
                // <fsPath>::<ClassName>::<method>
                innerClassName = secondPart;
                testMethodName = thirdPart;
            } else if (parts.length === 2) {
                // Either <fsPath>::<ClassName>  OR  <fsPath>::   (shouldn't happen)
                if (secondPart !== "") {
                    innerClassName = secondPart;
                }
            } else if (parts.length >= 4) {
                // <fsPath>::::<method>  → parts = [fsPath, "", "", method...]
                // (split("::") on "path::::method" gives ["path","","","method"])
                testMethodName = parts[3];
            }

            const fileUri = vscode.Uri.file(fsPath);
            const workspaceFolder = vscode.workspace.getWorkspaceFolder(fileUri);
            if (!workspaceFolder) {
                run.failed(item, new vscode.TestMessage("No workspace folder found."));
                resolve();
                return;
            }

            const projectPath = workspaceFolder.uri.fsPath;
            const godotPath = await this.getGodotPath();

            if (!godotPath) {
                run.failed(item, new vscode.TestMessage("Could not find Godot executable. Check gut-extension settings."));
                resolve();
                return;
            }

            // Extract just the filename (e.g. "test_bar.gd") for -gselect
            const scriptName = fsPath.replace(/^.*[\\/]/, "");

            let cmd = `"${godotPath}" --headless --path "${projectPath}" -s res://addons/gut/gut_cmdln.gd`;
            cmd += ` -gselect=${scriptName}`;

            if (innerClassName) {
                cmd += ` -ginner_class=${innerClassName}`;
            }
            if (testMethodName) {
                cmd += ` -gunit_test_name=${testMethodName}`;
            }

            // Pass through any additional options configured by the user
            const additionalOptions = utils.getGutExtensionSetting("additionalOptions", "");
            if (additionalOptions) {
                cmd += ` ${additionalOptions}`;
            }

            cmd += " -gexit";

            log.appendLine(`🖥️  ${cmd}`);

            exec(cmd, { cwd: projectPath }, (error, stdout, stderr) => {
                log.appendLine("--- OUTPUT ---");
                log.appendLine(stdout);
                if (stderr) { log.appendLine("--- STDERR ---\n" + stderr); }
                log.appendLine("--------------");

                this.applyResults(item, run, stdout, stderr, testMethodName);
                resolve();
            });
        });
    }

    /**
     * Parses GUT output and marks each test item passed/failed.
     */
    private applyResults(
        item: vscode.TestItem,
        run: vscode.TestRun,
        stdout: string,
        stderr: string,
        specificMethod?: string,
    ) {
        const hasFailures =
            stdout.includes("failing tests") ||
            stdout.includes("[Failed]:") ||
            /Failing Tests\s+[1-9]/.test(stdout);

        const hasPasses =
            stdout.includes("passed") ||
            stdout.includes("[Passed]:") ||
            /Passing Tests\s+[1-9]/.test(stdout);

        const isCrash =
            stdout.includes("File not found") ||
            stdout.includes("SCRIPT ERROR:") ||
            (!hasFailures && !hasPasses);

        if (isCrash) {
            run.failed(
                item,
                new vscode.TestMessage(`Engine Error:\n${stdout}\n${stderr}`),
            );
            item.children.forEach((child) =>
                run.failed(child, new vscode.TestMessage("Parent crashed")),
            );
            return;
        }

        const updateItem = (it: vscode.TestItem, passed: boolean) => {
            if (passed) {
                run.passed(it);
            } else {
                // Try to find a more specific failure message
                const failMsg = this.extractFailureMessage(it.label, stdout);
                run.failed(it, new vscode.TestMessage(failMsg ?? "Test failed — see GUT Tests output panel."));
            }

            it.children.forEach((child) => {
                if (specificMethod && child.label !== specificMethod) return;

                if (!passed && stdout.includes(`- ${child.label}\n\t[Failed]:`)) {
                    const failMsg = this.extractFailureMessage(child.label, stdout);
                    run.failed(child, new vscode.TestMessage(failMsg ?? "Test failed."));
                } else if (stdout.includes(`* ${child.label}`)) {
                    run.passed(child);
                } else {
                    updateItem(child, passed);
                }
            });
        };

        if (hasFailures) {
            log.appendLine("❌ Failures detected.");
            updateItem(item, false);
        } else {
            log.appendLine("✅ All passed.");
            updateItem(item, true);
        }
    }

    /**
     * Tries to extract a human-readable failure block from GUT output for a
     * given test method name.
     *
     * GUT headless output typically looks like (one or more detail lines follow
     * the test name):
     *
     *   - test_fails
     *       [Failed]: assert_eq
     *         Expected :goodbye
     *         Got      :hello
     *         at: res://test/unit/test_spec.gd:15
     *
     * We capture everything from the first detail line up to (but not
     * including) the next test entry or a blank section separator.
     */
    private extractFailureMessage(methodName: string, stdout: string): string | undefined {
        // GUT output contains ANSI terminal escape codes — strip them first so
        // our patterns can match plain text reliably.
        // eslint-disable-next-line no-control-regex
        const plain = stdout.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");

        // Locate the line that starts the block for this method.
        // In the "Run Summary" section GUT marks each test with "- <name>".
        const lines = plain.split(/\r?\n/);
        const startIdx = lines.findIndex((l) =>
            new RegExp(`^\\s*-\\s+${methodName}\\s*$`).test(l),
        );
        if (startIdx === -1) { return undefined; }

        // Collect subsequent indented / detail lines until we hit the next
        // "- <something>" entry, a blank line that signals a new section, or EOF.
        const detailLines: string[] = [];
        for (let i = startIdx + 1; i < lines.length; i++) {
            const line = lines[i];
            // A new "- name" entry marks the end of this block
            if (/^\s*-\s+\w/.test(line)) { break; }
            // A completely blank line also ends the block
            if (line.trim() === "" && detailLines.length > 0) { break; }
            if (line.trim() !== "") {
                detailLines.push(line.trim());
            }
        }

        return detailLines.length > 0 ? detailLines.join("\n") : undefined;
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    /**
     * Gets the Godot executable path using the same logic as GutTerminal, but
     * returns undefined instead of throwing on failure.
     */
    private async getGodotPath(): Promise<string | undefined> {
        try {
            let editorPath: string = utils.getGutExtensionSetting("godotOverridePath", "");
            if (!editorPath) {
                editorPath = await vscode.commands.executeCommand<string>("godotTools.getGodotPath") ?? "";
            }
            return editorPath || undefined;
        } catch {
            return undefined;
        }
    }
}
