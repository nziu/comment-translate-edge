import * as vscode from "vscode";
import type { ITranslate, ITranslateOptions } from "comment-translate-manager";

import {
  DEFAULT_TIMEOUT_SECONDS,
  MAX_TEXT_LENGTH,
  formatTranslatorLink,
  translateWithPolicy,
  type TranslatePolicyConfig,
} from "./edgeCore";

const CONFIG_SECTION = "edgeTranslate";

let output: vscode.OutputChannel | undefined;

export function setOutputChannel(channel: vscode.OutputChannel | undefined): void {
  output = channel;
}

function log(message: string): void {
  output?.appendLine(`[${new Date().toISOString()}] ${message}`);
}

function readConfig(): TranslatePolicyConfig {
  const configuration = vscode.workspace.getConfiguration(CONFIG_SECTION);
  return {
    timeoutSeconds: configuration.get<number>("timeoutSeconds", DEFAULT_TIMEOUT_SECONDS),
    allowInUntrustedWorkspaces: configuration.get<boolean>(
      "allowInUntrustedWorkspaces",
      false,
    ),
  };
}

export class EdgeTranslate implements ITranslate {
  get maxLen(): number {
    return MAX_TEXT_LENGTH;
  }

  async translate(content: string, options: ITranslateOptions = {}): Promise<string> {
    return translateWithPolicy(content, options, {
      uiLanguage: vscode.env.language,
      isTrusted: vscode.workspace.isTrusted,
      config: readConfig(),
      log,
    });
  }

  link(content: string, options: ITranslateOptions = {}): string {
    return formatTranslatorLink(content, options.to, vscode.env.language);
  }

  isSupported(_src: string): boolean {
    return true;
  }
}
