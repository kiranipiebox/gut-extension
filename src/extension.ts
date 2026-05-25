import { GutTools } from "./gut-tools";
// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import { GutVSCodePanel } from "./gut-vscode-panel";

// this method is called when your extension is activated
// your extension is activated the very first time the command is executed
export function activate(context: vscode.ExtensionContext) {
	let tools = new GutTools();
	tools.activate();

	// Initialise the native VS Code Testing Panel integration
	new GutVSCodePanel(context);
}

// this method is called when your extension is deactivated
export function deactivate() {}
