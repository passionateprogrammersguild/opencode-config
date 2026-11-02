import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { SpecManager } from '../../tools/specManager';

describe('SpecManager', () => {
  let specManager: SpecManager;
  let testRoot: string;

  beforeEach(() => {
    testRoot = path.join(os.tmpdir(), `specmanager-test-${Date.now()}`);
    // Override the private specsRoot by manipulating the instance or using a mock if it were a param
    // Since specsRoot is private and hardcoded to HOME/.opencode/specs, we must monkey-patch or use a subclass for testing
    specManager = new SpecManager() as any;
    specManager.specsRoot = testRoot;

    const dirs = ['open', 'active', 'done', 'blocked'];
    dirs.forEach(dir => fs.mkdirSync(path.join(testRoot, dir), { recursive: true }));
  });

  afterEach(() => {
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  it('should poll available specs in open directory', async () => {
    fs.writeFileSync(path.join(testRoot, 'open', '01_test.md'), 'content');
    fs.writeFileSync(path.join(testRoot, 'open', '02_test.md'), 'content');
    fs.writeFileSync(path.join(testRoot, 'open', 'ignore.txt'), 'content');

    const specs = await specManager.pollSpecs();
    expect(specs).toEqual(['01_test.md', '02_test.md']);
  });

  it('should claim the highest priority spec', async () => {
    fs.writeFileSync(path.join(testRoot, 'open', '02_test.md'), 'content');
    fs.writeFileSync(path.join(testRoot, 'open', '01_test.md'), 'content');

    const claimedPath = await specManager.claimSpec();
    
    expect(claimedPath).toContain('01_test.md');
    expect(claimedPath).toContain('active');
    expect(fs.existsSync(path.join(testRoot, 'open', '01_test.md'))).toBe(false);
    expect(fs.existsSync(claimedPath)).toBe(true);
  });

  it('should throw error when no specs available to claim', async () => {
    await expect(specManager.claimSpec()).rejects.toThrow('No specs available to claim');
  });

  it('should transition spec to done', async () => {
    const activePath = path.join(testRoot, 'active', 'test.md');
    fs.writeFileSync(activePath, 'content');

    const newPath = await specManager.transitionSpec(activePath, 'done');
    
    expect(newPath).toContain('done');
    expect(fs.existsSync(activePath)).toBe(false);
    expect(fs.existsSync(newPath)).toBe(true);
  });

  it('should transition spec to blocked and append reason', async () => {
    const activePath = path.join(testRoot, 'active', 'test.md');
    fs.writeFileSync(activePath, '## Findings log\nExisting');

    const reason = 'Missing API key';
    const newPath = await specManager.transitionSpec(activePath, 'blocked', reason);
    
    const content = fs.readFileSync(newPath, 'utf8');
    expect(content).toContain('## Findings log');
    expect(content).toContain(reason);
    expect(fs.existsSync(newPath)).toBe(true);
  });

  it('should create findings log if it does not exist', async () => {
    const specPath = path.join(testRoot, 'active', 'test.md');
    fs.writeFileSync(specPath, 'Just content');

    await specManager.appendFinding(specPath, 'New finding');
    
    const content = fs.readFileSync(specPath, 'utf8');
    expect(content).toContain('## Findings log');
    expect(content).toContain('New finding');
  });
});
