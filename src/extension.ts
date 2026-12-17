import type { ITranslateRegistry } from "comment-translate-manager";
import * as vscode from "vscode";

import { EdgeTranslate, setOutputChannel } from "./edgeTranslate";

export function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel("Edge Translate");
  setOutputChannel(output);
  context.subscriptions.push(output, {
    dispose: () => setOutputChannel(undefined),
  });

  output.appendLine(
    `Edge Translate activated. Workspace trusted: ${vscode.workspace.isTrusted}.`,
  );

  // Expose the plugin to Comment Translate.
  return {
    extendTranslate(registry: ITranslateRegistry) {
      registry("edge", EdgeTranslate);
    },
  };
}

export function deactivate() {
  setOutputChannel(undefined);
}
