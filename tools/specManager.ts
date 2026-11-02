import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Manages the lifecycle of specifications in the .opencode/specs directory.
 */
export class SpecManager {
  private readonly specsRoot = path.join(process.env.HOME || '', '.opencode', 'specs');

  /**
   * Polls for available specs in the 'open' directory.
   * @returns A list of available spec files sorted by priority (filename).
   */
  async pollSpecs(): Promise<string[]> {
    const openDir = path.join(this.specsRoot, 'open');
    if (!fs.existsSync(openDir)) return [];
    
    return fs.readdirSync(openDir)
      .filter(f => f.endsWith('.md'))
      .sort();
  }

  /**
   * Claims the highest priority spec by moving it from 'open' to 'active'.
   * @returns The absolute path to the claimed spec.
   * @throws Error if no specs are available to claim.
   */
  async claimSpec(): Promise<string> {
    const available = await this.pollSpecs();
    if (available.length === 0) throw new Error('No specs available to claim');

    const specName = available[0];
    const oldPath = path.join(this.specsRoot, 'open', specName);
    const newPath = path.join(this.specsRoot, 'active', specName);

    fs.mkdirSync(path.join(this.specsRoot, 'active'), { recursive: true });
    fs.renameSync(oldPath, newPath);

    return newPath;
  }

  /**
   * Transitions a spec to a new state (done, blocked).
   * @param specPath The current absolute path of the spec.
   * @param status The target status directory ('done' or 'blocked').
   * @param reason Optional reason for the transition, primarily for 'blocked'.
   * @returns The new absolute path of the spec.
   */
  async transitionSpec(specPath: string, status: 'done' | 'blocked', reason?: string): Promise<string> {
    const specName = path.basename(specPath);
    const targetDir = path.join(this.specsRoot, status);
    const newPath = path.join(targetDir, specName);

    fs.mkdirSync(targetDir, { recursive: true });
    fs.renameSync(specPath, newPath);

    if (reason) {
      await this.appendFinding(newPath, reason);
    }

    return newPath;
  }

  /**
   * Appends a finding or reason to the '## Findings log' section of a spec.
   * @param specPath The absolute path to the spec file.
   * @param message The message to append.
   */
  async appendFinding(specPath: string, message: string): Promise<void> {
    let content = fs.readFileSync(specPath, 'utf8');
    const logHeader = '## Findings log';
    const timestamp = new Date().toISOString();
    const entry = `\n- [${timestamp}] ${message}`;

    if (content.includes(logHeader)) {
      content = content.replace(logHeader, `${logHeader}${entry}`);
    } else {
      content += `\n\n${logHeader}${entry}\n`;
    }

    fs.writeFileSync(specPath, content, 'utf8');
  }
}

export const specManager = new SpecManager();
