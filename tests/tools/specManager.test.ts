import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { SpecManager } from '../../tools/specManager';

describe('SpecManager', () => {
  let specManager: SpecManager;
  let testRoot: string;

  beforeEach(() => {
    testRoot = path.join(os.tmpdir(), `specmanager-test-${Date.now()}`);
    specManager = new SpecManager() as any;
    specManager.specsRoot = testRoot;

    const dirs = ['open', 'active', 'done', 'blocked'];
    dirs.forEach(dir => fs.mkdirSync(path.join(testRoot, dir), { recursive: true }));
  });

  afterEach(() => {
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  it('should poll available specs as topic/name.md relative paths', async () => {
    fs.mkdirSync(path.join(testRoot, 'open', 'topic-a'), { recursive: true });
    fs.mkdirSync(path.join(testRoot, 'open', 'topic-b'), { recursive: true });
    fs.writeFileSync(path.join(testRoot, 'open', 'topic-a', '01_spec.md'), 'content');
    fs.writeFileSync(path.join(testRoot, 'open', 'topic-b', '02_spec.md'), 'content');
    fs.writeFileSync(path.join(testRoot, 'open', 'topic-a', 'ignore.txt'), 'content');

    const specs = await specManager.pollSpecs();
    expect(specs).toEqual(['topic-a/01_spec.md', 'topic-b/02_spec.md']);
  });

  it('should recursively walk nested topic folders', async () => {
    fs.mkdirSync(path.join(testRoot, 'open', 'nested', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(testRoot, 'open', 'nested', 'deep', '03_spec.md'), 'content');
    fs.writeFileSync(path.join(testRoot, 'open', 'flat.md'), 'content');

    const specs = await specManager.pollSpecs();
    expect(specs).toEqual(['flat.md', 'nested/deep/03_spec.md']);
  });

  it('should claim the highest priority spec preserving the topic subfolder', async () => {
    fs.mkdirSync(path.join(testRoot, 'open', 'topic-a'), { recursive: true });
    fs.writeFileSync(path.join(testRoot, 'open', 'topic-a', '02_spec.md'), 'content');
    fs.writeFileSync(path.join(testRoot, 'open', 'topic-a', '01_spec.md'), 'content');

    const claimedPath = await specManager.claimSpec();

    expect(claimedPath).toContain('topic-a');
    expect(claimedPath).toContain('active');
    expect(claimedPath).toContain('01_spec.md');
    expect(fs.existsSync(path.join(testRoot, 'open', 'topic-a', '01_spec.md'))).toBe(false);
    expect(fs.existsSync(claimedPath)).toBe(true);
    expect(fs.existsSync(path.join(testRoot, 'active', 'topic-a', '01_spec.md'))).toBe(true);
  });

  it('should throw error when no specs available to claim', async () => {
    await expect(specManager.claimSpec()).rejects.toThrow('No specs available to claim');
  });

  it('should transition spec to done preserving the topic subfolder', async () => {
    fs.mkdirSync(path.join(testRoot, 'active', 'topic-a'), { recursive: true });
    const activePath = path.join(testRoot, 'active', 'topic-a', 'test.md');
    fs.writeFileSync(activePath, 'content');

    const newPath = await specManager.transitionSpec(activePath, 'done');

    expect(newPath).toContain('topic-a');
    expect(newPath).toContain('done');
    expect(fs.existsSync(activePath)).toBe(false);
    expect(fs.existsSync(newPath)).toBe(true);
    expect(fs.existsSync(path.join(testRoot, 'done', 'topic-a', 'test.md'))).toBe(true);
  });

  it('should transition spec to blocked preserving the topic subfolder and append reason', async () => {
    fs.mkdirSync(path.join(testRoot, 'active', 'topic-a'), { recursive: true });
    const activePath = path.join(testRoot, 'active', 'topic-a', 'test.md');
    fs.writeFileSync(activePath, '## Findings log\nExisting');

    const reason = 'Missing API key';
    const newPath = await specManager.transitionSpec(activePath, 'blocked', reason);

    const content = fs.readFileSync(newPath, 'utf8');
    expect(content).toContain('## Findings log');
    expect(content).toContain(reason);
    expect(fs.existsSync(newPath)).toBe(true);
    expect(fs.existsSync(path.join(testRoot, 'blocked', 'topic-a', 'test.md'))).toBe(true);
  });

  it('should create findings log if it does not exist', async () => {
    fs.mkdirSync(path.join(testRoot, 'active', 'topic-a'), { recursive: true });
    const specPath = path.join(testRoot, 'active', 'topic-a', 'test.md');
    fs.writeFileSync(specPath, 'Just content');

    await specManager.appendFinding(specPath, 'New finding');

    const content = fs.readFileSync(specPath, 'utf8');
    expect(content).toContain('## Findings log');
    expect(content).toContain('New finding');
  });
});
