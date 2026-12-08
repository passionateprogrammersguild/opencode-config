import * as fs from 'fs';
import * as path from 'path';

/**
 * Manages the lifecycle of specifications in the .opencode/specs directory.
 *
 * Specs live under `specs/<state>/<topic>/<name>.md` where `state` is one of
 * `draft`, `open`, `active`, `blocked`, `done` and `<topic>` namespaces the
 * specs written from one plan. State transitions preserve the `<topic>/`
 * subfolder.
 */
export class SpecManager {
  private readonly specsRoot = path.join(process.env.HOME || '', '.opencode', 'specs');

  /**
   * Splits a spec's relative path into [topic, name]. A spec relative path has
   * the form `<topic>/<name>.md`.
   */
  private splitTopicName(relativePath: string): { topic: string; name: string } {
    const parts = relativePath.split(path.sep);
    if (parts.length < 2) {
      throw new Error(`Spec relative path must include a topic folder: ${relativePath}`);
    }
    const name = parts.pop() as string;
    const topic = parts.join(path.sep);
    return { topic, name };
  }

  /**
   * Returns the absolute path for a spec given its state, topic, and name.
   */
  private specPath(state: string, topic: string, name: string): string {
    return path.join(this.specsRoot, state, topic, name);
  }

  /**
   * Polls for available specs in the 'open' directory.
   * Recursively walks open/ with fs.Dirent and returns `<topic>/<name>.md`
   * relative paths, sorted by priority (filename).
   * @returns A list of available spec files sorted by priority (filename).
   */
  async pollSpecs(): Promise<string[]> {
    const openDir = path.join(this.specsRoot, 'open');
    if (!fs.existsSync(openDir)) return [];

    const specs: string[] = [];
    const walk = (dir: string): void => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          const relative = path.relative(openDir, full);
          specs.push(relative);
        }
      }
    };
    walk(openDir);

    return specs.sort();
  }

  /**
   * Claims the highest priority spec by moving it from 'open' to 'active',
   * preserving the `<topic>/` subfolder.
   * @returns The absolute path to the claimed spec.
   * @throws Error if no specs are available to claim.
   */
  async claimSpec(): Promise<string> {
    const available = await this.pollSpecs();
    if (available.length === 0) throw new Error('No specs available to claim');

    const relative = available[0];
    const { topic, name } = this.splitTopicName(relative);
    const oldPath = this.specPath('open', topic, name);
    const newPath = this.specPath('active', topic, name);

    fs.mkdirSync(path.dirname(newPath), { recursive: true });
    fs.renameSync(oldPath, newPath);

    return newPath;
  }

  /**
   * Transitions a spec to a new state (done, blocked), preserving the
   * `<topic>/` subfolder.
   * @param specPath The current absolute path of the spec.
   * @param status The target status directory ('done' or 'blocked').
   * @param reason Optional reason for the transition, primarily for 'blocked'.
   * @returns The new absolute path of the spec.
   */
  async transitionSpec(specPath: string, status: 'done' | 'blocked', reason?: string): Promise<string> {
    const relative = path.relative(this.specsRoot, specPath);
    // Strip the leading state folder (e.g. 'active/') so only <topic>/<name>.md remains.
    const withoutState = relative.split(path.sep).slice(1).join(path.sep);
    const { topic, name } = this.splitTopicName(withoutState);
    const targetDir = path.join(this.specsRoot, status, topic);
    const newPath = path.join(targetDir, name);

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
