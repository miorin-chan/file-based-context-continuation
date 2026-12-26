import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ContextContinuationError,
  DEFAULT_ARCHIVED_OPENINGS,
  DEFAULT_OPENINGS,
  DEFAULT_PROMPT_TEMPLATE,
  composeHandoffPayload,
  defaultArchivedOpeningForLocale,
  defaultOpeningForLocale,
  evaluatePlaceholderContent,
  expandDirPlaceholder,
  extractAssistantMarkdown,
  extractContextTargets,
  extractRecordReadmeMeta,
  formatContextMention,
  formatLocalDate,
  hasUserOverride,
  httpStatusForContextErrorCode,
  isPlainObject,
  matchContextTargets,
  normalizeContextDir,
  parseMarkdownPathTarget,
  parseRecordName,
  previewList,
  promoteRecordReadmeStatus,
  renderDefaultRecordTemplate,
  renderRecordTemplate,
  resolveOpeningText,
  resolvePromptText,
  scanMarkdownLinkDestinations,
  templateConfigFromOptionalString,
  toContextContinuationError,
  validateContextDir,
  validateRecordDate,
  validateRecordSlug,
  validateWorkspaceContextDir,
  applyWorkspaceContextPatch,
  isEmptyWorkspaceContextConfig,
  parseWorkspaceContextConfig,
  parseWorkspaceContextPatch,
} from '../dist/core/index.js'

test('validateContextDir accepts valid paths, rejects invalid ones, and normalizeContextDir falls back', () => {
  assert.deepEqual(validateContextDir('tasks'), { ok: true, normalized: 'tasks' })
  assert.deepEqual(validateContextDir('  ./tasks/records/  '), { ok: true, normalized: 'tasks/records' })
  assert.deepEqual(validateContextDir('/Users/demo/notes/'), { ok: true, normalized: '/Users/demo/notes' })
  assert.deepEqual(validateContextDir('C:\\work\\context dir\\'), { ok: true, normalized: 'C:/work/context dir' })
  assert.deepEqual(validateContextDir('docs//active/./notes'), { ok: true, normalized: 'docs/active/notes' })

  for (const [input, reason] of [
    ['   ', 'empty'],
    ['/', 'root'],
    ['.', 'root'],
    ['C:/', 'root'],
    ['//server/share/tasks', 'root'],
    ['../tasks', 'traversal'],
    ['tasks/../secrets', 'traversal'],
    ['tasks/"bad"', 'control-or-quote'],
    ['tasks\nnotes', 'control-or-quote'],
  ] as const) {
    assert.deepEqual(validateContextDir(input), { ok: false, reason }, input)
  }
  assert.equal(normalizeContextDir(undefined), 'tasks')
  assert.equal(normalizeContextDir('../outside'), 'tasks')
  assert.equal(normalizeContextDir('./work/tasks/'), 'work/tasks')
})

test('prompt templates, placeholder mode rules, and localized openings', () => {
  assert.equal(
    expandDirPlaceholder('Store in {{dir}}/ and keep {{other}} literal ({{dir}}).', 'records'),
    'Store in records/ and keep {{other}} literal (records).',
  )
  const active = resolvePromptText({})
  assert.ok(active.includes('tasks/') && active.includes('context_records') && active.includes('read-only background') && !active.includes('{{dir}}') && !active.includes('.deadbeef'))

  const placeholder = resolvePromptText({ contextDir: 'notes', placeholderByDefault: true, prompt: { mode: 'builtin' } })
  const lifecycle = placeholder.split('\n').slice(2, 4).join('\n')
  assert.ok(placeholder.includes('.deadbeef') && placeholder.includes('context_records') && placeholder.includes('read-only background'))
  // Custom template identical to built-in text stays custom (appends lifecycle rather than swapping templates).
  assert.equal(
    resolvePromptText({ contextDir: 'notes', placeholderByDefault: true, prompt: { mode: 'custom', template: DEFAULT_PROMPT_TEMPLATE } }),
    `${expandDirPlaceholder(DEFAULT_PROMPT_TEMPLATE, 'notes')}\n\n${lifecycle}`,
  )
  assert.equal(
    resolvePromptText({ contextDir: 'notes', placeholderByDefault: true, prompt: { mode: 'custom', template: 'Custom {{dir}}' } }),
    `Custom notes\n\n${lifecycle}`,
  )
  assert.equal(
    resolvePromptText({ contextDir: 'notes', placeholderByDefault: true, prompt: { mode: 'custom', template: 'H {{dir}}\n{{lifecycle}}\nF' } }),
    `H notes\n${lifecycle}\nF`,
  )
  assert.equal(
    resolvePromptText({ contextDir: 'notes', placeholderByDefault: true, prompt: { mode: 'custom', template: 'Already .deadbeef in {{dir}}' } }),
    'Already .deadbeef in notes',
  )
  assert.equal(resolvePromptText({ contextDir: 'notes', placeholderByDefault: true, prompt: { mode: 'disabled' } }), '')

  assert.equal(defaultOpeningForLocale('zh-CN'), DEFAULT_OPENINGS.zh)
  assert.equal(defaultOpeningForLocale('fr_FR'), DEFAULT_OPENINGS.fr)
  assert.equal(defaultOpeningForLocale('unknown-xx'), DEFAULT_OPENINGS.en)
  assert.equal(defaultArchivedOpeningForLocale('zh-CN'), DEFAULT_ARCHIVED_OPENINGS.zh)
  assert.equal(defaultArchivedOpeningForLocale('fr_FR'), DEFAULT_ARCHIVED_OPENINGS.fr)
  assert.equal(defaultArchivedOpeningForLocale('unknown-xx'), DEFAULT_ARCHIVED_OPENINGS.en)
  assert.equal(hasUserOverride(undefined, 'contextDir'), false)
  assert.equal(hasUserOverride({ contextDir: 'notes' }, 'contextDir'), true)
  assert.deepEqual(templateConfigFromOptionalString(undefined), { mode: 'builtin' })
  assert.deepEqual(templateConfigFromOptionalString('  '), { mode: 'disabled' })
  assert.deepEqual(templateConfigFromOptionalString('Hi {{dir}}'), { mode: 'custom', template: 'Hi {{dir}}' })
  assert.equal(
    resolveOpeningText({ contextDir: 'notes', opening: { mode: 'builtin' }, localizedDefaultOpening: 'Read {{dir}}/.' }),
    'Read notes/.',
  )
  assert.equal(
    resolveOpeningText({ contextDir: 'notes', opening: { mode: 'disabled' }, localizedDefaultOpening: 'Read {{dir}}/.' }),
    '',
  )
  assert.equal(
    resolveOpeningText({ contextDir: 'notes', opening: { mode: 'custom', template: 'Go {{dir}}/' }, locale: 'zh' }),
    'Go notes/',
  )
  assert.equal(
    resolveOpeningText({ contextDir: 'notes', opening: { mode: 'builtin' }, locale: 'zh', archived: true }),
    DEFAULT_ARCHIVED_OPENINGS.zh.replace('{{dir}}', 'notes'),
  )
  assert.equal(
    resolveOpeningText({ contextDir: 'notes', opening: { mode: 'disabled' }, locale: 'zh', archived: true }),
    '',
  )
  assert.equal(
    resolveOpeningText({ contextDir: 'notes', opening: { mode: 'custom', template: 'Custom {{dir}}/' }, locale: 'zh', archived: true }),
    'Custom notes/',
  )
})

test('markdown link scanning, target matching (file & directory), and handoff composition', () => {
  assert.equal(
    extractAssistantMarkdown([{ kind: 'reasoning', text: 'skip' }, { kind: 'text', text: 'A' }, { kind: 'text', text: '' }, { kind: 'text', text: 'B' }]),
    'A\n\nB',
  )
  const scanned = scanMarkdownLinkDestinations([
    '[inline](tasks/a.md "t"), [angle](<tasks/my task/b.md>), [ref][p], [col][], [sc].',
    'Skip `code [c](tasks/ic.md)` and ![img](tasks/img.png). Wrap [![t](tasks/t.png)](tasks/w.md).',
    '```md\n[f](tasks/f.md)\n```\n~~~\n[z](tasks/z.md)\n~~~',
    '[p]: <tasks/p.md>\n[col]: tasks/col.md\n[sc]: tasks/sc.md',
  ].join('\n'))
  assert.deepEqual(scanned, ['tasks/a.md', 'tasks/my task/b.md', 'tasks/p.md', 'tasks/col.md', 'tasks/sc.md', 'tasks/w.md'])

  assert.equal(formatContextMention('/tmp/bad"quote.md'), undefined)
  assert.equal(formatContextMention('/repo/tasks/my dir/'), '@"/repo/tasks/my dir/"')
  assert.deepEqual(parseMarkdownPathTarget('file:///C:/work/tasks/a.md'), { path: 'C:/work/tasks/a.md', directory: false })

  // Already-decoded literal '%' must not fail URI decoding.
  assert.deepEqual(
    matchContextTargets({ targetPaths: ['/repo/docs/context/2026-12-24-demo/100%-coverage.md'], contextDir: 'docs/context', cwd: '/repo' }),
    [{ kind: 'file', path: '/repo/docs/context/2026-12-24-demo/100%-coverage.md', subpath: '2026-12-24-demo/100%-coverage.md', label: '100%-coverage.md', mention: '@/repo/docs/context/2026-12-24-demo/100%-coverage.md' }],
  )

  const md = [
    '[a](tasks/2026-12-24-alpha/) [a-dup](file:///repo/tasks/2026-12-24-alpha/#goal)',
    '[a-f](</repo/tasks/2026-12-24-alpha/README.md#L10-L20>) [a-f2](tasks/2026-12-24-alpha/README.md:5)',
    '[b-f](tasks/2026-12-24-beta/README.md) [sd](<tasks/my folder/>) [sf](<tasks/my folder/plan notes.md>)',
    '[ea](tasks/a/evidence/) [eb](tasks/b/evidence/)',
    '[root](tasks/) [root-u](file:///repo/tasks/) [dl](tasks/dir/:12)',
    '[web](https://example.com/tasks/a.md) [sch](dsh-session:abc) [bad](tasks/%E0%A4%A.md)',
    '[sib](tasks-old/README.md) [arc](archive/tasks/2026-12-24-alpha/README.md) [esc](tasks/../README.md)',
  ].join('\n')
  const targets = extractContextTargets({ markdown: md, contextDir: 'tasks', cwd: '/repo' })
  assert.deepEqual(targets.map(t => ({ kind: t.kind, label: t.label, mention: t.mention })), [
    { kind: 'directory', label: '2026-12-24-alpha/', mention: '@/repo/tasks/2026-12-24-alpha/' },
    { kind: 'file', label: '2026-12-24-alpha/README.md', mention: '@/repo/tasks/2026-12-24-alpha/README.md' },
    { kind: 'file', label: '2026-12-24-beta/README.md', mention: '@/repo/tasks/2026-12-24-beta/README.md' },
    { kind: 'directory', label: 'my folder/', mention: '@"/repo/tasks/my folder/"' },
    { kind: 'file', label: 'plan notes.md', mention: '@"/repo/tasks/my folder/plan notes.md"' },
    { kind: 'directory', label: 'a/evidence/', mention: '@/repo/tasks/a/evidence/' },
    { kind: 'directory', label: 'b/evidence/', mention: '@/repo/tasks/b/evidence/' },
  ])

  assert.equal(
    composeHandoffPayload({ targets: targets.slice(0, 4), contextDir: 'tasks', locale: 'zh' }).promptText,
    `@/repo/tasks/2026-12-24-alpha/ @/repo/tasks/2026-12-24-alpha/README.md @/repo/tasks/2026-12-24-beta/README.md @"/repo/tasks/my folder/"\n\n${DEFAULT_OPENINGS.zh}`,
  )
  assert.equal(
    composeHandoffPayload({ targets: targets.slice(0, 2), contextDir: 'tasks', opening: { mode: 'disabled' } }).promptText,
    '@/repo/tasks/2026-12-24-alpha/ @/repo/tasks/2026-12-24-alpha/README.md',
  )
  assert.equal('archived' in composeHandoffPayload({ targets: targets.slice(0, 1), contextDir: 'tasks', locale: 'en' }), false)
  const archivedPayload = composeHandoffPayload({ targets: targets.slice(0, 1), contextDir: 'notes', locale: 'zh', archived: true })
  assert.equal(archivedPayload.archived, true)
  assert.equal(archivedPayload.openingText, DEFAULT_ARCHIVED_OPENINGS.zh.replace('{{dir}}', 'notes'))
  assert.equal(composeHandoffPayload({ targets: [] }).promptText, '')

  // Trailing cluster skips earlier incidental links and trailing sign-off prose.
  const narrative = [
    'Checked [old](tasks/2026-01-01-old/README.md) earlier; unrelated.',
    'Applied fix and ran tests.',
    'Updated [now/](tasks/2026-12-24-now/)\n\nAnd [plan](tasks/2026-12-24-now/plan.md).',
    'Let me know if you want to continue.',
  ].join('\n\n')
  assert.deepEqual(
    extractContextTargets({ markdown: narrative, contextDir: 'tasks', cwd: '/repo' }).map(t => t.label),
    ['2026-12-24-now/', 'plan.md'],
  )
  assert.deepEqual(
    extractContextTargets({ markdown: narrative, contextDir: 'tasks', cwd: '/repo', scope: 'all' }).map(t => t.label),
    ['README.md', '2026-12-24-now/', 'plan.md'],
  )

  // Trailing cluster bridges single-line colon lead-ins, emphasis labels, and sibling/child headings
  // while still blocking prose paragraphs, link-bearing lead-ins, double gaps, and new higher headings.
  const bridgedLeadIn = [
    'Earlier [old](tasks/2026-01-01-old/README.md).',
    'Applied changes and verified.',
    'Main record: [README.md](tasks/2026-12-24-now/README.md).',
    '详细数据见：',
    '- [report.md](tasks/2026-12-24-now/report.md)',
    '**补充材料**',
    '- [notes.md](tasks/2026-12-24-now/notes.md)',
    'Done.',
  ].join('\n\n')
  assert.deepEqual(
    extractContextTargets({ markdown: bridgedLeadIn, contextDir: 'tasks', cwd: '/repo' }).map(t => t.label),
    ['README.md', 'report.md', 'notes.md'],
  )
  const bridgedHeadings = [
    'Early body mention [old](tasks/2026-01-01-old/README.md).',
    '## Related Context',
    '- [a.md](tasks/2026-12-24-now/a.md)',
    '### Details',
    '- [b.md](tasks/2026-12-24-now/b.md)',
    '### Follow-up',
    '- [c.md](tasks/2026-12-24-now/c.md)',
  ].join('\n\n')
  assert.deepEqual(
    extractContextTargets({ markdown: bridgedHeadings, contextDir: 'tasks', cwd: '/repo' }).map(t => t.label),
    ['a.md', 'b.md', 'c.md'],
  )
  const parentHeadingCut = [
    '### Details',
    '- [b.md](tasks/2026-12-24-now/b.md)',
    '## Separate Section',
    '- [c.md](tasks/2026-12-24-now/c.md)',
  ].join('\n\n')
  assert.deepEqual(
    extractContextTargets({ markdown: parentHeadingCut, contextDir: 'tasks', cwd: '/repo' }).map(t => t.label),
    ['c.md'],
  )
  const blockedBridges = [
    'First [prev](tasks/2026-01-01-old/README.md).',
    'This is an ordinary sentence explaining what changed.',
    'Second [mid](tasks/2026-12-24-now/mid.md).',
    'See [outside](docs/guide.md):',
    'Third [after-link](tasks/2026-12-24-now/after-link.md).',
    'Lead one:',
    'Lead two:',
    'Fourth [after-double](tasks/2026-12-24-now/after-double.md).',
  ].join('\n\n')
  assert.deepEqual(
    extractContextTargets({ markdown: blockedBridges, contextDir: 'tasks', cwd: '/repo' }).map(t => t.label),
    ['after-double.md'],
  )
  const blockedHeadingCut = [
    'Mentioned [old](tasks/2026-01-01-old/README.md) in the body.',
    '### Related Context',
    '- [final.md](tasks/2026-12-24-now/final.md)',
  ].join('\n\n')
  assert.deepEqual(
    extractContextTargets({ markdown: blockedHeadingCut, contextDir: 'tasks', cwd: '/repo' }).map(t => t.label),
    ['final.md'],
  )
  // Sibling top-level ## chapters, H1 boundaries, and unparented ### siblings must not bridge.
  const siblingH2Cut = [
    '## 背景回顾',
    '之前在 [old](tasks/2026-01-01-old/) 遇到过类似问题。',
    '## 本轮记录',
    '已写入 [now](tasks/2026-12-26-now/)。',
  ].join('\n\n')
  assert.deepEqual(
    extractContextTargets({ markdown: siblingH2Cut, contextDir: 'tasks', cwd: '/repo' }).map(t => t.label),
    ['2026-12-26-now/'],
  )
  for (const h1Next of ['## 本轮记录', '### 本轮记录']) {
    const h1Cut = [
      '# 总结',
      '参考 [old](tasks/2026-01-01-old/)。',
      h1Next,
      '已写入 [now](tasks/2026-12-26-now/)。',
    ].join('\n\n')
    assert.deepEqual(
      extractContextTargets({ markdown: h1Cut, contextDir: 'tasks', cwd: '/repo' }).map(t => t.label),
      ['2026-12-26-now/'],
      h1Next,
    )
  }
  const unparentedH3Cut = [
    '### Details',
    '- [b.md](tasks/2026-12-24-now/b.md)',
    '### Follow-up',
    '- [c.md](tasks/2026-12-24-now/c.md)',
  ].join('\n\n')
  assert.deepEqual(
    extractContextTargets({ markdown: unparentedH3Cut, contextDir: 'tasks', cwd: '/repo' }).map(t => t.label),
    ['c.md'],
  )
  // Single-line italic sentences and period-terminated bold lines must not bridge.
  for (const sentenceBridge of ['*All checks passed.*', '_Verified locally._', '**Done.**', '**已完成。**']) {
    const blockedEmphasis = [
      'Earlier [old](tasks/2026-01-01-old/README.md).',
      sentenceBridge,
      '- [now.md](tasks/2026-12-26-now/now.md)',
    ].join('\n\n')
    assert.deepEqual(
      extractContextTargets({ markdown: blockedEmphasis, contextDir: 'tasks', cwd: '/repo' }).map(t => t.label),
      ['now.md'],
      sentenceBridge,
    )
  }
})

test('pure lifecycle rules: naming, template rendering, promotion, and placeholder thresholds', () => {
  assert.equal(formatLocalDate(new Date(2026, 11, 21, 23, 30, 0)), '2026-12-21')
  assert.deepEqual(validateRecordDate('2026-12-24'), { date: '2026-12-24', year: '2026' })
  assert.throws(() => validateRecordDate('2026-02-30'), /Invalid calendar date/)
  assert.throws(() => validateRecordDate('2026/12/24'), /YYYY-MM-DD/)

  assert.equal(validateRecordSlug('fix-sidebar'), 'fix-sidebar')
  assert.throws(() => validateRecordSlug('2026-12-21-already-dated'), /without a YYYY-MM-DD prefix.*already-dated" with --date 2026-12-21/)
  for (const bad of ['_template', '../escape', 'UpperCase']) {
    assert.throws(() => validateRecordSlug(bad), /Invalid task slug/, bad)
  }
  assert.deepEqual(parseRecordName('2026-12-24-alpha'), { name: '2026-12-24-alpha', date: '2026-12-24', year: '2026', slug: 'alpha' })
  assert.equal(parseRecordName('2026-02-30-alpha'), undefined)
  assert.equal(parseRecordName('not-dated'), undefined)

  const doc = renderDefaultRecordTemplate({ title: 'Price $100', date: '2026-12-24', placeholder: true })
  assert.deepEqual(extractRecordReadmeMeta(doc, 'fallback'), { title: 'Price $100', status: 'placeholder' })
  const promoted = promoteRecordReadmeStatus(doc)
  assert.equal(promoted.updated, true)
  assert.ok(promoted.text.includes('- Status: in-progress'))
  assert.equal(promoteRecordReadmeStatus(promoted.text).updated, false)

  const rendered = renderRecordTemplate({
    template: '# {{title}}\n- Status: {{status}}\n- Record: {{dir}}/{{name}} ({{slug}})\n',
    title: 'Save $& literally',
    date: '2026-12-24',
    slug: 'save-cost',
    name: '2026-12-24-save-cost',
    contextDir: 'docs/context',
    placeholder: true,
  })
  assert.ok(rendered.includes('# Save $& literally') && rendered.includes('- Record: docs/context/2026-12-24-save-cost (save-cost)'))

  // Exact placeholder heuristic thresholds: 8 lines pass; 9 lines or 401 chars fail.
  const tpl = '# <Title>\n\n- Status: placeholder\n- Area: \n'
  const atLimit = evaluatePlaceholderContent({
    templateText: tpl,
    readmeText: ['# Note', '- Status: placeholder', '- Area: pay', ...Array.from({ length: 8 }, (_, i) => `- ${i}`)].join('\n'),
  })
  assert.equal(atLimit.looksLikePlaceholder, true)
  assert.equal(atLimit.substantiveLines, 8)

  assert.match(
    evaluatePlaceholderContent({ templateText: tpl, readmeText: ['# N', ...Array.from({ length: 9 }, (_, i) => `- ${i}`)].join('\n') }).reasons[0]!,
    /substantive line/,
  )
  assert.match(
    evaluatePlaceholderContent({ templateText: tpl, readmeText: `# L\n\n${'a'.repeat(401)}\n` }).reasons[0]!,
    /char\(s\) beyond template/,
  )
  const established = evaluatePlaceholderContent({
    readmeText: '# Real\n- [x] Done\n',
    extraFiles: ['out/report.md'],
    externalReferences: [{ file: 'docs/DESIGN.md', line: 12 }],
  })
  assert.equal(established.looksLikePlaceholder, false)
  assert.equal(established.completedCheckboxes, 1)
  assert.equal(established.reasons.length, 3)

  assert.equal(isPlainObject({}), true)
  assert.equal(isPlainObject([]), false)
  assert.equal(isPlainObject(null), false)
  assert.equal(previewList(['a', 'b', 'c'], 2), 'a, b, +1 more')

  assert.equal(httpStatusForContextErrorCode('not-found'), 404)
  for (const code of ['already-exists', 'scratch-not-empty', 'placeholder-established'] as const) {
    assert.equal(httpStatusForContextErrorCode(code), 409)
  }
  for (const code of ['invalid-input', 'missing-template', 'reserved-directory', 'outside-context', 'not-a-directory'] as const) {
    assert.equal(httpStatusForContextErrorCode(code), 400)
  }
  assert.equal(toContextContinuationError(new Error('boom'), 'not-found').code, 'not-found')
  const domain = new ContextContinuationError('outside-context', 'nope')
  assert.equal(toContextContinuationError(domain, 'not-found'), domain)
})

test('workspace config validation rejects absolute paths and prompt injection, and merges canonically', () => {
  assert.deepEqual(validateWorkspaceContextDir('./docs/notes/'), { ok: true, normalized: 'docs/notes' })
  for (const [input, reason] of [
    ['/abs/tasks', 'absolute'],
    ['\\win\\tasks', 'absolute'],
    ['C:/work/tasks', 'absolute'],
    ['../escape', 'traversal'],
    ['', 'empty'],
    ['.', 'root'],
    ['tasks/"q"', 'control-or-quote'],
  ] as const) {
    assert.deepEqual(validateWorkspaceContextDir(input), { ok: false, reason }, input)
  }

  assert.deepEqual(parseWorkspaceContextConfig('bad'), {})
  assert.deepEqual(parseWorkspaceContextConfig({
    contextDir: '/abs/evil',
    placeholderByDefault: true,
    requireTemplate: 'yes',
    prompt: { mode: 'custom', template: 'injected' },
    opening: { mode: 'custom', template: 'Read {{dir}}' },
    extra: 1,
  }), {
    placeholderByDefault: true,
    opening: { mode: 'custom', template: 'Read {{dir}}' },
  })
  assert.equal(isEmptyWorkspaceContextConfig({}), true)
  assert.equal(isEmptyWorkspaceContextConfig({ requireTemplate: false }), false)

  assert.equal(parseWorkspaceContextPatch({ prompt: { mode: 'disabled' } }).ok, false)
  assert.equal(parseWorkspaceContextPatch({ contextDir: '/abs' }).ok, false)
  assert.equal(parseWorkspaceContextPatch({ opening: { mode: 'custom', template: '   ' } }).ok, false)
  assert.equal(parseWorkspaceContextPatch({ placeholderByDefault: 'true' }).ok, false)
  const validPatch = parseWorkspaceContextPatch({
    opening: { mode: 'disabled' },
    requireTemplate: true,
    contextDir: './records/',
  })
  assert.ok(validPatch.ok)
  const merged = applyWorkspaceContextPatch({ placeholderByDefault: true }, validPatch.value)
  assert.deepEqual(Object.keys(merged), ['contextDir', 'placeholderByDefault', 'requireTemplate', 'opening'])
  assert.deepEqual(applyWorkspaceContextPatch(merged, {
    contextDir: null,
    placeholderByDefault: null,
    requireTemplate: null,
    opening: null,
  }), {})
})
