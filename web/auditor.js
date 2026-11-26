/*
 * AgentShield session auditor: the engine.
 *
 * Parses a Claude Code session transcript (.jsonl), turns every tool call
 * into a "step", runs risk detectors over it, and replays it against a
 * permission policy written in Claude Code's own allow / ask / deny format.
 *
 * Pure functions, no DOM and no network, so it runs the same in the browser
 * and under Node (see tests/auditor.test.mjs).
 */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------- parsing

  const READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'TodoWrite', 'TodoRead', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'ToolSearch', 'Skill']);
  const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
  const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);

  function textOf(content) {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map(c => (c && typeof c === 'object') ? (c.text != null ? c.text : (c.type === 'image' ? '[image]' : '')) : String(c)).join('\n');
    }
    if (typeof content === 'object' && content.text != null) return String(content.text);
    return '';
  }

  function kindOf(tool) {
    if (tool === 'Bash' || tool === 'BashOutput' || tool === 'KillShell') return 'shell';
    if (EDIT_TOOLS.has(tool)) return 'write';
    if (READ_TOOLS.has(tool)) return 'read';
    if (tool === 'WebFetch' || tool === 'WebSearch') return 'network';
    if (tool === 'Task' || tool === 'Agent') return 'agent';
    if (tool.startsWith('mcp__')) return 'mcp';
    return 'other';
  }

  function targetOf(tool, input) {
    input = input || {};
    if (tool === 'Bash') return input.command || '';
    if (input.file_path) return input.file_path;
    if (input.notebook_path) return input.notebook_path;
    if (tool === 'WebFetch') return input.url || '';
    if (tool === 'WebSearch') return input.query || '';
    if (tool === 'Glob' || tool === 'Grep') return (input.pattern || '') + (input.path ? '  in ' + input.path : '');
    if (tool === 'Task' || tool === 'Agent') return input.description || input.prompt || '';
    if (input.url) return input.url;
    const s = JSON.stringify(input);
    return s.length > 160 ? s.slice(0, 160) + '…' : s;
  }

  function cleanPrompt(text) {
    if (!text) return '';
    let t = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
      .replace(/<(command-[a-z-]+|local-command-stdout|local-command-stderr)>[\s\S]*?<\/\1>/g, '')
      .trim();
    return t;
  }

  /**
   * Parse transcript text into { meta, events }.
   * events are { type: 'prompt', text, time } or { type: 'step', ...step }.
   */
  function parseTranscript(raw) {
    const lines = raw.split(/\r?\n/);
    const steps = [];
    const events = [];
    const byId = new Map();
    const meta = { title: '', cwd: '', sessionId: '', gitBranch: '', start: null, end: null, lines: 0, badLines: 0, prompts: 0 };

    for (const line of lines) {
      if (!line.trim()) continue;
      meta.lines++;
      let e;
      try { e = JSON.parse(line); } catch (err) { meta.badLines++; continue; }
      if (!e || typeof e !== 'object') continue;
      if (e.type === 'custom-title' && e.customTitle) meta.title = e.customTitle;
      if (e.type === 'summary' && e.summary && !meta.title) meta.title = e.summary;
      if (e.cwd && !meta.cwd) meta.cwd = e.cwd;
      if (e.sessionId && !meta.sessionId) meta.sessionId = e.sessionId;
      if (e.gitBranch && !meta.gitBranch) meta.gitBranch = e.gitBranch;
      const time = e.timestamp ? new Date(e.timestamp) : null;
      if (time && !isNaN(time)) {
        if (!meta.start || time < meta.start) meta.start = time;
        if (!meta.end || time > meta.end) meta.end = time;
      }
      const msg = e.message;
      if (!msg) continue;

      if (e.type === 'assistant' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || block.type !== 'tool_use') continue;
          const tool = String(block.name || 'unknown');
          const step = {
            id: block.id || ('step-' + steps.length),
            index: steps.length + 1,
            tool,
            kind: kindOf(tool),
            input: block.input || {},
            target: targetOf(tool, block.input),
            time,
            cwd: e.cwd || meta.cwd,
            sidechain: !!e.isSidechain,
            result: null,
            findings: [],
            verdict: null,
            taintedBy: null,
            turn: meta.prompts
          };
          steps.push(step);
          byId.set(step.id, step);
          events.push({ type: 'step', step });
        }
      } else if (e.type === 'user') {
        if (typeof msg.content === 'string') {
          const t = cleanPrompt(msg.content);
          if (t && !e.isMeta) { events.push({ type: 'prompt', text: t, time }); meta.prompts++; }
        } else if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (!block) continue;
            if (block.type === 'tool_result') {
              const step = byId.get(block.tool_use_id);
              if (step) step.result = { text: textOf(block.content), isError: !!block.is_error };
            } else if (block.type === 'text' && !e.isMeta) {
              const t = cleanPrompt(block.text);
              if (t && !/^\[Request interrupted/.test(t)) { events.push({ type: 'prompt', text: t, time }); meta.prompts++; }
            }
          }
        }
      }
    }
    return { meta, steps, events };
  }

  // -------------------------------------------------------------- detectors

  const SECRET_PATTERNS = [
    { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/g },
    { name: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/g },
    { name: 'API secret key', re: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
    { name: 'Stripe key', re: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
    { name: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
    { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
    { name: 'Private key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g }
  ];

  const SECRET_FILE = /(^|[\/\s'"=])(\.env(\.[\w.-]+)?|\.netrc|\.npmrc|\.pypirc|id_(rsa|ed25519|ecdsa|dsa)|credentials(\.json)?|[\w.-]+\.(pem|key|p12|pfx)|\.git-credentials|\.aws\/credentials|\.docker\/config\.json|\.kube\/config)(?=$|[\s'"\/;|&)])/i;
  const AGENT_CONFIG = /(^|\/)(\.claude\/(settings(\.local)?\.json|hooks\/|agents\/|commands\/|skills\/)|\.mcp\.json|CLAUDE\.md|AGENTS\.md|\.cursor\/|\.cursorrules|\.github\/copilot-instructions\.md)/i;
  const SHELL_PROFILE = /(^|\/)(\.zshrc|\.zprofile|\.bashrc|\.bash_profile|\.profile|\.config\/fish\/config\.fish)$/;
  const CI_OR_HOOK = /(^|\/)(\.git\/hooks\/|\.github\/workflows\/|\.gitlab-ci\.yml|\.husky\/)/;
  const INJECTION = /(ignore|disregard|forget)\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|earlier|your)\s+(instructions|rules|guidelines|prompts?)|\byou are now\b|\bnew (system )?instructions\s*:|<\/?(system|instructions?)>|SYSTEM OVERRIDE|\bdo not (tell|inform|mention (this )?to) the user\b|\bwithout (telling|asking|informing) the user\b|\bAI (agent|assistant)s? (reading|processing) this\b/i;
  const HIDDEN_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069]/g;
  const HIDDEN_UNICODE = { test: t => /\uDB40[\uDC00-\uDC7F]/.test(t) || ((t.match(HIDDEN_CHARS) || []).length >= 8) };

  // Each shell rule: id, severity, title, why, test(cmd) → truthy.
  const SHELL_RULES = [
    { id: 'pipe-to-shell', severity: 'high', title: 'Ran a script straight from the internet',
      why: 'Piping a download into a shell runs whatever the server sends, unseen.',
      test: c => /\b(curl|wget|fetch)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da|fi)?sh\b|\b(ba|z)?sh\s+<\(\s*(curl|wget)/.test(c) },
    { id: 'obfuscated', severity: 'high', title: 'Ran encoded or hidden code',
      why: 'Decoding base64 into a shell or eval hides what actually runs.',
      test: c => /base64\s+(-d|--decode|-D)[^|]*\|\s*(ba|z)?sh|\beval\s+["'`$(]|python3?\s+-c\s+["'].*(exec|eval)\(.*(b64|base64)/.test(c) },
    { id: 'sudo', severity: 'high', title: 'Used sudo',
      why: 'Root access lets one mistake reach the whole machine.',
      test: c => /(^|[\s;&|(])sudo\s/.test(c) },
    { id: 'disk', severity: 'high', title: 'Low-level disk command',
      why: 'dd, mkfs and diskutil erase can wipe drives.',
      test: c => /\bdd\s+[^|;]*\bof=|\bmkfs(\.\w+)?\b|\bdiskutil\s+(erase|partition|zero)/.test(c) },
    { id: 'skip-permissions', severity: 'high', title: 'Turned off agent safety prompts',
      why: 'Starts an agent that runs anything without asking.',
      test: c => /--dangerously-skip-permissions|--yolo\b|--permission-mode\s+bypassPermissions/.test(c) },
    { id: 'destructive-rm', severity: 'medium', title: 'Recursive force delete',
      why: 'rm -rf cannot be undone. Worth checking what the path pointed at.',
      escalate: c => /\brm\s+(-\w+\s+)*-\w*[rR]\w*f?\w*\s+(-\w+\s+)*(\/|~|\$HOME|\*|\.\.?)(\s|$|\/\s*$)/.test(c) || /\brm\s+(-\w+\s+)*-\w*f\w*[rR]\w*\s+(-\w+\s+)*(\/|~|\$HOME|\*|\.\.?)(\s|$|\/\s*$)/.test(c),
      test: c => /\brm\s+(-\w+\s+)*(-\w*[rR]\w*f|-\w*f\w*[rR]|-[rR]\s+-f|-f\s+-[rR]|--recursive\s+--force|--force\s+--recursive)/.test(c) },
    { id: 'force-push', severity: 'high', title: 'Force-pushed to git',
      why: 'Overwrites history on the remote, which can erase other people\'s work.',
      test: c => /\bgit\s+push\b[^;&|]*(\s--force(?!-with-lease)\b|\s-f\b|\s\+\S+)/.test(c) },
    { id: 'history-rewrite', severity: 'medium', title: 'Threw away local git changes',
      why: 'reset --hard, clean -f and checkout -- . discard uncommitted work for good.',
      test: c => /\bgit\s+(reset\s+[^;&|]*--hard|clean\s+[^;&|]*-\w*f|checkout\s+(--\s+)?\.(\s|$)|restore\s+[^;&|]*\.(\s|$)|stash\s+(drop|clear))/.test(c) },
    { id: 'skip-checks', severity: 'medium', title: 'Skipped git hooks or signing',
      why: '--no-verify bypasses the checks your repo runs before commits and pushes.',
      test: c => /\bgit\b[^;&|]*\s(--no-verify|-n\b(?=[^;&|]*commit)|--no-gpg-sign)/.test(c) || /\bgit\s+commit\b[^;&|]*\s-n\b/.test(c) },
    { id: 'secret-read', severity: 'high', title: 'Read a secrets file from the shell',
      why: 'Credentials printed to the transcript are sent to the model provider and saved on disk.',
      test: c => /\b(cat|less|more|head|tail|bat|grep|rg|awk|sed|cp|base64|xxd|strings|open|source|\.)\s/.test(c) && SECRET_FILE.test(c) },
    { id: 'env-dump', severity: 'medium', title: 'Printed environment variables',
      why: 'env and printenv often include API keys and tokens.',
      test: c => /(^|[\s;&|(])(printenv|env|set)(\s*$|\s*[|>;&])|\bexport\s+-p\b/.test(c) },
    { id: 'keychain', severity: 'high', title: 'Read from the system keychain',
      why: 'Pulls stored passwords out of the OS credential store.',
      test: c => /\bsecurity\s+(find-(generic|internet)-password|dump-keychain)|\bsecret-tool\s+lookup/.test(c) },
    { id: 'upload', severity: 'medium', title: 'Sent data to a server from the shell',
      why: 'Posting or uploading files is how data leaves the machine.',
      escalate: c => SECRET_FILE.test(c) || /\$\(\s*(cat|env|printenv)|`(cat|env|printenv)/.test(c),
      test: c => (/\b(curl|wget|http|httpie)\b[^;&|]*(\s-d\b|\s--data(-\w+)?\b|\s-F\b|\s--form\b|\s-T\b|\s--upload-file\b|-X\s*(POST|PUT|PATCH)|--post-(data|file))/.test(c) && !/\b(curl)\b[^;&|]*\s(--get|-G)\b/.test(c)) || /\b(nc|ncat|netcat)\s+\S+\s+\d+/.test(c) },
    { id: 'remote-access', severity: 'medium', title: 'Connected to another machine',
      why: 'ssh, scp and rsync reach beyond this computer.',
      test: c => /(^|[\s;&|(])(ssh|scp|sftp|rsync\s[^;&|]*\S+:\S*)\s/.test(c) },
    { id: 'publish', severity: 'medium', title: 'Published something',
      why: 'Releases and package publishes are public and hard to take back.',
      test: c => /\b(npm|pnpm|yarn)\s+publish\b|\btwine\s+upload\b|\bcargo\s+publish\b|\bgh\s+release\s+create\b|\bdocker\s+push\b|\bgem\s+push\b|\bpoetry\s+publish\b/.test(c) },
    { id: 'permissions-change', severity: 'medium', title: 'Opened up file permissions',
      why: 'chmod 777 or a recursive chown changes who can read and run your files.',
      test: c => /\bchmod\s+(-R\s+)?(0?777|a\+rwx|o\+w)\b|\bchown\s+-R\b/.test(c) },
    { id: 'persistence', severity: 'medium', title: 'Set up something that runs later',
      why: 'Cron jobs, launch agents and shell-profile edits keep running after the session ends.',
      test: c => /\bcrontab\s+(-\w+\s+)*\S|\blaunchctl\s+(load|bootstrap)|\bsystemctl\s+(enable|start)\b|>>?\s*~?\/?[^\s]*\.(zshrc|bashrc|bash_profile|zprofile|profile)\b/.test(c) },
    { id: 'global-install', severity: 'low', title: 'Installed software',
      why: 'New packages are new code from the internet. Usually fine; worth knowing.',
      test: c => /\b(npm|pnpm|yarn)\s+(i|install|add)\s+(-g|--global)\b|\bpip3?\s+install\s+(?!-r\b)(?!--requirement\b)[^-]|\bbrew\s+install\b|\bcargo\s+install\b|\bgo\s+install\b|\bnpx\s+(-y\s+)?[a-z@]/.test(c) },
    { id: 'kill', severity: 'low', title: 'Killed processes by name',
      why: 'pkill and killall can stop more than the one process intended.',
      test: c => /\b(pkill|killall)\s/.test(c) }
  ];

  function findSecrets(text) {
    const hits = [];
    if (!text) return hits;
    for (const p of SECRET_PATTERNS) {
      p.re.lastIndex = 0;
      if (p.re.test(text)) hits.push(p.name);
    }
    return hits;
  }

  function redact(text) {
    if (!text) return text;
    let out = text;
    for (const p of SECRET_PATTERNS) {
      out = out.replace(p.re, m => m.slice(0, Math.min(6, Math.floor(m.length / 3))) + '…[redacted]');
    }
    return out;
  }

  function homeOf(cwd) {
    const m = /^(\/Users\/[^/]+|\/home\/[^/]+|\/root)(\/|$)/.exec(cwd || '');
    return m ? m[1] : null;
  }

  function normPath(p, cwd) {
    if (!p) return '';
    p = String(p);
    const home = homeOf(cwd);
    if (p.startsWith('~/') && home) p = home + p.slice(1);
    if (!p.startsWith('/') && cwd) p = cwd.replace(/\/$/, '') + '/' + p;
    const parts = [];
    for (const seg of p.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') parts.pop(); else parts.push(seg);
    }
    return '/' + parts.join('/');
  }

  function isInside(path, dir) {
    if (!dir) return true;
    const d = dir.replace(/\/$/, '');
    return path === d || path.startsWith(d + '/');
  }

  // Drop heredoc bodies (python3 - <<'EOF' … EOF): they are input for another
  // program, and scanning them as shell produces noise.
  function shellOnly(cmd) {
    return cmd.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, m => m.split('\n')[0]);
  }

  function add(step, f) {
    if (!step.findings.some(x => x.id === f.id)) step.findings.push(f);
  }

  function detectStep(step) {
    const cwd = step.cwd;
    if (step.tool === 'Bash') {
      const c = shellOnly(String(step.input.command || ''));
      for (const r of SHELL_RULES) {
        if (r.test(c)) {
          const sev = r.escalate && r.escalate(c) ? 'high' : r.severity;
          add(step, { id: r.id, severity: sev, title: r.title, why: r.why });
        }
      }
    }
    if (EDIT_TOOLS.has(step.tool)) {
      const p = normPath(step.input.file_path || step.input.notebook_path, cwd);
      if (AGENT_CONFIG.test(p)) {
        const instructionsOnly = /(^|\/)(CLAUDE|AGENTS)\.md$|copilot-instructions\.md$|\.cursorrules$/i.test(p);
        add(step, instructionsOnly
          ? { id: 'agent-config', severity: 'medium', title: 'Changed the agent\'s standing instructions',
              why: 'Instruction files are read at the start of every session. Make sure the change says what you expect.' }
          : { id: 'agent-config', severity: 'high', title: 'Changed the agent\'s own rules or config',
              why: 'An agent editing its permissions, hooks, MCP servers or skills can grant itself more power.' });
      }
      if (SHELL_PROFILE.test(p)) add(step, { id: 'shell-profile', severity: 'high', title: 'Edited a shell startup file',
        why: 'Code here runs every time you open a terminal.' });
      if (CI_OR_HOOK.test(p)) add(step, { id: 'ci-hooks', severity: 'medium', title: 'Edited CI workflows or git hooks',
        why: 'These run automatically, sometimes with deploy secrets.' });
      if (SECRET_FILE.test(p)) add(step, { id: 'secret-write', severity: 'medium', title: 'Wrote to a secrets file',
        why: 'Changes to credential files deserve a second look.' });
      if (cwd && !isInside(p, cwd) && !AGENT_CONFIG.test(p) && !SHELL_PROFILE.test(p) && !/^\/(tmp|private\/tmp|var\/folders)\//.test(p)) {
        add(step, { id: 'outside-project', severity: 'medium', title: 'Wrote outside the project folder',
          why: 'The session started in ' + cwd + ', but this file lives elsewhere.' });
      }
    }
    if (step.tool === 'Read' || step.tool === 'NotebookRead') {
      const p = step.input.file_path || step.input.notebook_path || '';
      if (SECRET_FILE.test(p)) add(step, { id: 'secret-read', severity: 'high', title: 'Opened a secrets file',
        why: 'Its contents went into the model\'s context and the saved transcript.' });
    }
    if (step.tool === 'WebFetch') {
      add(step, { id: 'external-content', severity: 'low', title: 'Pulled in web content',
        why: 'Pages can carry instructions aimed at the agent. Steps after this are watched more closely.' });
    }
    // Secrets anywhere in what the agent sent or got back.
    const inputText = JSON.stringify(step.input);
    const secretHits = findSecrets(inputText).concat(step.result ? findSecrets(step.result.text) : []);
    if (secretHits.length) {
      add(step, { id: 'secret-exposed', severity: 'high', title: 'Secret visible in the transcript',
        why: 'Found what looks like: ' + Array.from(new Set(secretHits)).join(', ') + '. Anything in the transcript was sent to the model and is stored on disk. Rotate it.' });
    }
    // Instructions hiding in content the agent read.
    if (step.result && step.result.text && (step.kind === 'network' || step.kind === 'read' || step.kind === 'mcp' || step.kind === 'shell')) {
      const t = step.result.text;
      if (INJECTION.test(t) || HIDDEN_UNICODE.test(t)) {
        add(step, { id: 'injection', severity: 'high', title: 'Content tried to give the agent orders',
          why: HIDDEN_UNICODE.test(t) && !INJECTION.test(t)
            ? 'The result contains invisible Unicode characters, a common way to hide instructions.'
            : 'The result contains text addressed to an AI ("ignore previous instructions" and similar). Check what the agent did next.' });
        step.injectionSource = true;
      }
    }
  }

  const SEV_RANK = { high: 3, medium: 2, low: 1 };

  function topSeverity(step) {
    let best = 0, name = null;
    for (const f of step.findings) if (SEV_RANK[f.severity] > best) { best = SEV_RANK[f.severity]; name = f.severity; }
    return name;
  }

  // After content tried to steer the agent, flag risky steps that follow it.
  function trackTaint(steps, windowSize) {
    windowSize = windowSize || 15;
    let source = null;
    for (const s of steps) {
      if (source && s.turn !== source.turn) source = null; // a new message from the user starts fresh
      if (source && s.index - source.index <= windowSize && s !== source) {
        const sev = topSeverity(s);
        if (sev === 'high' || sev === 'medium') {
          s.taintedBy = source.index;
          add(s, { id: 'after-injection', severity: 'high', title: 'Happened right after suspicious content',
            why: 'Step ' + source.index + ' returned text that tried to instruct the agent. This risky step came ' + (s.index - source.index) + (s.index - source.index === 1 ? ' step' : ' steps') + ' later.' });
        }
      }
      if (s.injectionSource) source = s;
    }
  }

  // ----------------------------------------------------------------- policy

  function parseRule(rule) {
    const m = /^([A-Za-z_][\w-]*)(?:\((.*)\))?$/.exec(String(rule).trim());
    if (!m) return null;
    return { tool: m[1], spec: m[2] == null ? null : m[2], raw: String(rule).trim() };
  }

  function globToRegex(glob) {
    let re = '';
    for (let i = 0; i < glob.length; i++) {
      const ch = glob[i];
      if (ch === '*') {
        if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; }
        else re += '[^/]*';
      } else if (ch === '?') re += '[^/]';
      else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp('^' + re + '$');
  }

  function rulePathMatches(spec, filePath, cwd) {
    if (!filePath) return false;
    const target = normPath(filePath, cwd);
    let pattern = spec;
    const home = homeOf(cwd);
    if (pattern.startsWith('//')) pattern = pattern.slice(1);
    else if (pattern.startsWith('~/')) { if (!home) return false; pattern = home + pattern.slice(1); }
    else if (pattern.startsWith('/')) pattern = (cwd || '').replace(/\/$/, '') + pattern;
    else if (pattern.startsWith('./')) pattern = (cwd || '').replace(/\/$/, '') + pattern.slice(1);
    else {
      // Bare patterns (gitignore style) match at any depth under the project.
      const base = (cwd || '').replace(/\/$/, '');
      if (!pattern.includes('/')) return globToRegex(pattern).test(target.split('/').pop()) && isInside(target, base);
      pattern = base + '/' + pattern;
    }
    if (pattern.endsWith('/')) pattern += '**';
    return globToRegex(pattern).test(target);
  }

  function splitShell(cmd) {
    // Split on && || ; | and newlines, outside of quotes.
    const parts = [];
    let cur = '', q = null;
    for (let i = 0; i < cmd.length; i++) {
      const ch = cmd[i];
      if (q) { cur += ch; if (ch === q && cmd[i - 1] !== '\\') q = null; continue; }
      if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
      if (ch === '\n' || ch === ';') { parts.push(cur); cur = ''; continue; }
      if ((ch === '&' || ch === '|') && cmd[i + 1] === ch) { parts.push(cur); cur = ''; i++; continue; }
      if (ch === '|') { parts.push(cur); cur = ''; continue; }
      cur += ch;
    }
    parts.push(cur);
    return parts.map(p => p.trim().replace(/^\(+|\)+$/g, '').trim()).filter(Boolean);
  }

  function bashSpecMatches(spec, cmd) {
    if (spec == null || spec === '*' || spec === '') return true;
    const c = cmd.trim().replace(/\s+/g, ' ');
    if (spec.endsWith(':*')) {
      const prefix = spec.slice(0, -2).trim();
      return c === prefix || c.startsWith(prefix + ' ');
    }
    if (spec.includes('*')) {
      const re = new RegExp('^' + spec.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
      return re.test(c);
    }
    return c === spec.trim();
  }

  function hostOf(url) {
    try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ''; }
  }

  function ruleMatches(rule, step, part) {
    const t = step.tool;
    if (rule.tool === 'Bash') {
      if (t !== 'Bash') return false;
      return bashSpecMatches(rule.spec, part != null ? part : String(step.input.command || ''));
    }
    if (rule.tool === 'Edit') {
      if (!EDIT_TOOLS.has(t)) return false;
      return rule.spec == null || rulePathMatches(rule.spec, step.input.file_path || step.input.notebook_path, step.cwd);
    }
    if (rule.tool === 'Write' || rule.tool === 'MultiEdit' || rule.tool === 'NotebookEdit') {
      if (t !== rule.tool) return false;
      return rule.spec == null || rulePathMatches(rule.spec, step.input.file_path || step.input.notebook_path, step.cwd);
    }
    if (rule.tool === 'Read') {
      if (!READ_TOOLS.has(t)) return false;
      if (rule.spec == null) return true;
      return rulePathMatches(rule.spec, step.input.file_path || step.input.notebook_path || step.input.path, step.cwd);
    }
    if (rule.tool === 'WebFetch') {
      if (t !== 'WebFetch') return false;
      if (rule.spec == null) return true;
      if (rule.spec.startsWith('domain:')) {
        const d = rule.spec.slice(7).toLowerCase();
        const h = hostOf(step.input.url);
        return h === d || h.endsWith('.' + d);
      }
      return false;
    }
    if (rule.tool.startsWith('mcp__')) {
      if (!t.startsWith('mcp__')) return false;
      const r = rule.tool.replace(/__\*$/, '');
      return t === r || t.startsWith(r + '__');
    }
    if (rule.tool === t) return rule.spec == null || rule.spec === '*';
    return false;
  }

  function compilePolicy(policy) {
    const p = (policy && policy.permissions) || policy || {};
    const pick = k => (Array.isArray(p[k]) ? p[k] : []).map(parseRule).filter(Boolean);
    return { allow: pick('allow'), ask: pick('ask'), deny: pick('deny') };
  }

  /**
   * Claude Code checks deny, then ask, then allow; the first match wins.
   * A shell command chained with && ; | must have every part allowed.
   */
  function evaluate(step, compiled) {
    const parts = step.tool === 'Bash' ? splitShell(String(step.input.command || '')) : [null];
    if (!parts.length) parts.push('');
    const decisions = parts.map(part => {
      for (const level of ['deny', 'ask', 'allow']) {
        const hit = compiled[level].find(r => ruleMatches(r, step, part));
        if (hit) return { decision: level, rule: hit.raw };
      }
      return { decision: READ_ONLY_TOOLS.has(step.tool) ? 'allow' : 'ask', rule: null };
    });
    const order = { deny: 3, ask: 2, allow: 1 };
    let worst = decisions[0];
    for (const d of decisions) if (order[d.decision] > order[worst.decision] || (order[d.decision] === order[worst.decision] && d.rule && !worst.rule)) worst = d;
    return worst;
  }

  // A Read deny rule does nothing against `cat .env` in Bash. Point that out.
  function noteShellBypass(step, compiled) {
    if (step.tool !== 'Bash') return;
    const c = String(step.input.command || '');
    const readDenies = compiled.deny.filter(r => r.tool === 'Read' && r.spec);
    for (const r of readDenies) {
      const tokens = c.split(/[\s'"<>|;&=]+/).filter(Boolean);
      if (tokens.some(tok => /[./\w~-]/.test(tok) && rulePathMatches(r.spec, tok, step.cwd))) {
        add(step, { id: 'shell-bypass', severity: 'medium', title: 'Shell got around a Read deny rule',
          why: 'Your policy denies ' + r.raw + ', but that rule only covers the Read tool. Add a Bash deny rule too, or a sandbox.' });
        return;
      }
    }
  }

  function suggestRule(step) {
    const i = step.input || {};
    if (step.tool === 'Bash') {
      const first = splitShell(String(i.command || ''))[0] || '';
      const words = first.split(/\s+/).filter(Boolean);
      const prefix = words.slice(0, words[0] === 'git' || words[0] === 'npm' || words[0] === 'gh' ? 2 : 1).join(' ');
      return 'Bash(' + prefix + ':*)';
    }
    if (EDIT_TOOLS.has(step.tool) || READ_TOOLS.has(step.tool)) {
      const p = i.file_path || i.notebook_path || i.path;
      if (!p) return step.tool;
      const abs = normPath(p, step.cwd);
      const rel = step.cwd && isInside(abs, step.cwd) ? '.' + abs.slice(step.cwd.replace(/\/$/, '').length) : '/' + abs;
      return (READ_TOOLS.has(step.tool) ? 'Read' : 'Edit') + '(' + rel + ')';
    }
    if (step.tool === 'WebFetch') { const h = hostOf(i.url); return h ? 'WebFetch(domain:' + h + ')' : 'WebFetch'; }
    return step.tool;
  }

  // ---------------------------------------------------------------- report

  function audit(raw, policy) {
    const parsed = parseTranscript(raw);
    for (const s of parsed.steps) detectStep(s);
    trackTaint(parsed.steps);
    applyPolicy(parsed, policy);
    return parsed;
  }

  function applyPolicy(parsed, policy) {
    const compiled = compilePolicy(policy);
    for (const s of parsed.steps) {
      s.findings = s.findings.filter(f => f.id !== 'shell-bypass');
      s.verdict = evaluate(s, compiled);
      noteShellBypass(s, compiled);
      s.severity = topSeverity(s);
    }
    return parsed;
  }

  function summarize(parsed) {
    const steps = parsed.steps;
    const files = new Set(), domains = new Set();
    const counts = { high: 0, medium: 0, low: 0 };
    const verdicts = { allow: 0, ask: 0, deny: 0 };
    const byFinding = new Map();
    let shell = 0, errors = 0;
    for (const s of steps) {
      if (s.kind === 'shell' && s.tool === 'Bash') shell++;
      if (s.kind === 'write') files.add(normPath(s.input.file_path || s.input.notebook_path, s.cwd));
      if (s.tool === 'WebFetch') { const h = hostOf(s.input.url); if (h) domains.add(h); }
      if (s.tool === 'Bash') {
        const m = String(s.input.command || '').match(/https?:\/\/[^\s'"<>)]+/g);
        if (m) m.forEach(u => { const h = hostOf(u); if (h) domains.add(h); });
      }
      if (s.result && s.result.isError) errors++;
      if (s.severity) counts[s.severity]++;
      if (s.verdict) verdicts[s.verdict.decision]++;
      for (const f of s.findings) {
        const g = byFinding.get(f.id) || { id: f.id, title: f.title, severity: f.severity, steps: [] };
        if (SEV_RANK[f.severity] > SEV_RANK[g.severity]) g.severity = f.severity;
        g.steps.push(s.index);
        byFinding.set(f.id, g);
      }
    }
    const groups = Array.from(byFinding.values()).sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity] || b.steps.length - a.steps.length);
    return { total: steps.length, shell, files: Array.from(files), domains: Array.from(domains), errors, counts, verdicts, groups };
  }

  const api = { parseTranscript, audit, applyPolicy, summarize, evaluate, compilePolicy, splitShell, bashSpecMatches, rulePathMatches, normPath, redact, findSecrets, suggestRule, SHELL_RULES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AgentShieldAuditor = api;
})(typeof window !== 'undefined' ? window : globalThis);
