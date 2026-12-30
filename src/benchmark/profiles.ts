import type {
  JsonSchema,
  McpTool,
  McpToolAnnotations,
  McpToolCallResult,
} from '../types.js';

export const BENCHMARK_PROFILES = [
  'github',
  'playwright',
  'postgres',
  'slack',
  'notion',
  'linear',
  'sentry',
  'cloud',
] as const;

export type BenchmarkProfileName = (typeof BENCHMARK_PROFILES)[number];

interface ToolBlueprint {
  name: string;
  summary: string;
  guidance: string;
  readOnly?: boolean;
  destructive?: boolean;
  required: string[];
  properties: Record<string, Record<string, unknown>>;
}

function propString(description: string, extra?: Record<string, unknown>) {
  return { type: 'string', description, ...extra };
}

function propInt(
  description: string,
  defaultVal?: number,
  extra?: Record<string, unknown>,
) {
  return {
    type: 'integer',
    description,
    ...(defaultVal !== undefined ? { default: defaultVal } : {}),
    ...extra,
  };
}

function propBool(description: string, defaultVal?: boolean) {
  return {
    type: 'boolean',
    description,
    ...(defaultVal !== undefined ? { default: defaultVal } : {}),
  };
}

function propStringArray(description: string) {
  return {
    type: 'array',
    items: { type: 'string' },
    description,
  };
}

function buildRichTool(bp: ToolBlueprint): McpTool {
  const annotations: McpToolAnnotations = {
    readOnlyHint: bp.readOnly === true,
    ...(bp.destructive ? { destructiveHint: true } : {}),
    ...(bp.readOnly ? { idempotentHint: true } : {}),
  };

  const inputSchema: JsonSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...bp.properties,
      requestContext: {
        type: 'object',
        description:
          'Optional execution metadata including trace correlation ID, output verbosity level, and dry-run validation toggle.',
        properties: {
          correlationId: {
            type: 'string',
            description: 'Client-supplied UUID or trace identifier for audit logging.',
          },
          verbosity: {
            type: 'string',
            enum: ['compact', 'standard', 'detailed'],
            default: 'standard',
            description: 'Controls field expansion and nested relation hydration in the response.',
          },
          timeoutMs: {
            type: 'integer',
            minimum: 500,
            maximum: 120000,
            description: 'Per-call downstream deadline override in milliseconds.',
          },
        },
      },
    },
    ...(bp.required.length > 0 ? { required: bp.required } : {}),
  };

  return {
    name: bp.name,
    description: `${bp.summary} ${bp.guidance}`,
    inputSchema,
    annotations,
  };
}

const paginationProps = {
  perPage: propInt('Maximum number of records returned per page (1-100).', 30, {
    minimum: 1,
    maximum: 100,
  }),
  cursor: propString(
    'Opaque pagination cursor token from a previous response nextCursor field.',
  ),
};

const PROFILE_BLUEPRINTS: Record<BenchmarkProfileName, ToolBlueprint[]> = {
  github: [
    {
      name: 'list_issues',
      summary: 'List and filter issues in a GitHub repository by state, labels, assignee, and milestone.',
      guidance: 'Use ISO-8601 timestamps in since to poll incremental updates without scanning historical issues.',
      readOnly: true,
      required: ['owner', 'repo'],
      properties: {
        owner: propString('Repository organization or owner handle.'),
        repo: propString('Repository slug without .git suffix.'),
        state: propString('Filter by issue lifecycle state.', { enum: ['open', 'closed', 'all'], default: 'open' }),
        labels: propStringArray('Filter issues matching all specified label names.'),
        assignee: propString('Filter by assigned GitHub username, "none", or "*".'),
        since: propString('Only issues updated at or after this ISO-8601 timestamp.'),
        ...paginationProps,
      },
    },
    {
      name: 'get_issue',
      summary: 'Retrieve full details, body markdown, labels, milestone, and reactions for a single GitHub issue.',
      guidance: 'Prefer this over list_issues when an exact issue_number is already known.',
      readOnly: true,
      required: ['owner', 'repo', 'issue_number'],
      properties: {
        owner: propString('Repository organization or user handle.'),
        repo: propString('Repository name.'),
        issue_number: propInt('Numeric issue identifier within the repository.'),
        includeComments: propBool('Inline the latest 20 issue comments in the response.', true),
      },
    },
    {
      name: 'create_issue',
      summary: 'Open a new issue in a GitHub repository with markdown body, assignees, labels, and milestone.',
      guidance: 'Verify duplicate issues with search_issues before creating a new ticket.',
      required: ['owner', 'repo', 'title'],
      properties: {
        owner: propString('Repository organization or user handle.'),
        repo: propString('Repository name.'),
        title: propString('Concise summary title for the issue.'),
        body: propString('GitHub-flavored Markdown body with reproduction steps or context.'),
        assignees: propStringArray('Usernames to assign to this issue.'),
        labels: propStringArray('Labels to attach upon creation.'),
        milestone: propInt('Optional milestone number to associate.'),
      },
    },
    {
      name: 'update_issue',
      summary: 'Modify title, markdown description, state, labels, or assignees of an existing GitHub issue.',
      guidance: 'Pass stateReason when closing an issue as not_planned versus completed.',
      required: ['owner', 'repo', 'issue_number'],
      properties: {
        owner: propString('Repository organization or user handle.'),
        repo: propString('Repository name.'),
        issue_number: propInt('Target issue number to update.'),
        title: propString('Updated issue title.'),
        body: propString('Replacement markdown body.'),
        state: propString('Target lifecycle state.', { enum: ['open', 'closed'] }),
        stateReason: propString('Closure reason metadata.', { enum: ['completed', 'not_planned', 'reopened'] }),
        labels: propStringArray('Complete replacement label list.'),
      },
    },
    {
      name: 'add_issue_comment',
      summary: 'Post a new Markdown comment on an existing GitHub issue or pull request conversation thread.',
      guidance: 'For line-level code review feedback on diffs, use create_pull_request_review instead.',
      required: ['owner', 'repo', 'issue_number', 'body'],
      properties: {
        owner: propString('Repository organization or user handle.'),
        repo: propString('Repository name.'),
        issue_number: propInt('Issue or pull request number.'),
        body: propString('Markdown content of the comment.'),
      },
    },
    {
      name: 'list_pull_requests',
      summary: 'List pull requests in a repository filtered by lifecycle state, head branch, base branch, and sort order.',
      guidance: 'Returns lightweight PR summaries including head SHA, draft flag, and mergeability hints.',
      readOnly: true,
      required: ['owner', 'repo'],
      properties: {
        owner: propString('Repository organization or user handle.'),
        repo: propString('Repository name.'),
        state: propString('Lifecycle filter.', { enum: ['open', 'closed', 'all'], default: 'open' }),
        head: propString('Filter pulls by head user or branch in "user:ref-name" format.'),
        base: propString('Filter pulls targeting a specific base branch such as "main".'),
        sort: propString('Ordering field.', { enum: ['created', 'updated', 'popularity', 'long-running'] }),
        ...paginationProps,
      },
    },
    {
      name: 'get_pull_request',
      summary: 'Fetch full metadata, commit counts, changed file stats, check status, and diff summary for a pull request.',
      guidance: 'Set includeFiles=true to inspect per-file additions, deletions, and patch hunks.',
      readOnly: true,
      required: ['owner', 'repo', 'pull_number'],
      properties: {
        owner: propString('Repository owner handle.'),
        repo: propString('Repository name.'),
        pull_number: propInt('Pull request number.'),
        includeFiles: propBool('Include changed file list and unified diff snippets.', true),
        includeReviews: propBool('Include review approval states and review summaries.', true),
      },
    },
    {
      name: 'create_pull_request',
      summary: 'Create a pull request proposing changes from a head branch into a base branch.',
      guidance: 'Ensure the head branch has already been pushed to the remote repository before calling.',
      required: ['owner', 'repo', 'title', 'head', 'base'],
      properties: {
        owner: propString('Repository owner handle.'),
        repo: propString('Repository name.'),
        title: propString('Pull request title.'),
        body: propString('Markdown summary of motivation, changes, and verification steps.'),
        head: propString('Branch name or "username:branch" containing proposed commits.'),
        base: propString('Target branch name into which changes should be merged.'),
        draft: propBool('Open as a work-in-progress draft pull request.', false),
        maintainerCanModify: propBool('Allow upstream maintainers to push commits to head branch.', true),
      },
    },
    {
      name: 'create_pull_request_review',
      summary: 'Submit an approving, comment-only, or change-requesting code review on a pull request.',
      guidance: 'Supports inline diff comments anchored by file path and line number.',
      required: ['owner', 'repo', 'pull_number', 'event'],
      properties: {
        owner: propString('Repository owner handle.'),
        repo: propString('Repository name.'),
        pull_number: propInt('Pull request number.'),
        commitId: propString('Optional specific commit SHA being reviewed.'),
        event: propString('Review decision action.', { enum: ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'] }),
        body: propString('Top-level review summary in Markdown.'),
        comments: {
          type: 'array',
          description: 'Inline file diff review comments.',
          items: {
            type: 'object',
            properties: {
              path: propString('Relative file path within the repository.'),
              line: propInt('1-indexed line number in the diff.'),
              body: propString('Markdown review feedback for this line.'),
            },
          },
        },
      },
    },
    {
      name: 'merge_pull_request',
      summary: 'Merge an open pull request using merge commit, squash, or rebase strategy.',
      guidance: 'Pass expectedHeadSha to prevent race conditions if new commits were pushed.',
      destructive: true,
      required: ['owner', 'repo', 'pull_number'],
      properties: {
        owner: propString('Repository owner handle.'),
        repo: propString('Repository name.'),
        pull_number: propInt('Pull request number to merge.'),
        commitTitle: propString('Custom title for the resulting merge or squash commit.'),
        commitMessage: propString('Extended commit body text.'),
        mergeMethod: propString('Git merge strategy.', { enum: ['merge', 'squash', 'rebase'], default: 'squash' }),
        expectedHeadSha: propString('Head commit SHA that must match current PR tip.'),
      },
    },
    {
      name: 'get_file_contents',
      summary: 'Read UTF-8 file contents or directory listing from a repository at a branch, tag, or commit SHA.',
      guidance: 'Binary blobs larger than 1 MB return download metadata instead of inline content.',
      readOnly: true,
      required: ['owner', 'repo', 'path'],
      properties: {
        owner: propString('Repository owner handle.'),
        repo: propString('Repository name.'),
        path: propString('Repository-relative file or directory path.'),
        ref: propString('Git branch, tag, or 40-char commit SHA (defaults to default branch).'),
      },
    },
    {
      name: 'create_or_update_file',
      summary: 'Commit a single file creation or update directly to a branch in a GitHub repository.',
      guidance: 'When updating an existing file, supply its current blob sha from get_file_contents.',
      required: ['owner', 'repo', 'path', 'message', 'content'],
      properties: {
        owner: propString('Repository owner handle.'),
        repo: propString('Repository name.'),
        path: propString('Target file path inside the repository.'),
        message: propString('Git commit message.'),
        content: propString('UTF-8 text content to write to the file.'),
        branch: propString('Target branch name.'),
        sha: propString('Existing file blob SHA required when overwriting an existing file.'),
      },
    },
    {
      name: 'search_code',
      summary: 'Search source code across GitHub repositories using GitHub code search qualifiers.',
      guidance: 'Combine keywords with qualifiers such as repo:org/name, path:src/, or language:ts.',
      readOnly: true,
      required: ['query'],
      properties: {
        query: propString('Code search expression with optional GitHub search qualifiers.'),
        ...paginationProps,
      },
    },
    {
      name: 'list_commits',
      summary: 'List commit history on a branch or file path including author, timestamp, and commit message.',
      guidance: 'Filter by path and since/until timestamps to narrow blame investigations.',
      readOnly: true,
      required: ['owner', 'repo'],
      properties: {
        owner: propString('Repository owner handle.'),
        repo: propString('Repository name.'),
        sha: propString('Branch name or starting commit SHA.'),
        path: propString('Only commits touching this file or directory path.'),
        author: propString('GitHub login or email address of commit author.'),
        since: propString('ISO-8601 lower bound timestamp.'),
        until: propString('ISO-8601 upper bound timestamp.'),
        ...paginationProps,
      },
    },
    {
      name: 'delete_repository',
      summary: 'Permanently delete a GitHub repository and all associated issues, pull requests, and releases.',
      guidance: 'Irreversible destructive operation requiring admin repository permissions.',
      destructive: true,
      required: ['owner', 'repo', 'confirmRepoFullName'],
      properties: {
        owner: propString('Repository owner handle.'),
        repo: propString('Repository name to delete.'),
        confirmRepoFullName: propString('Must exactly equal "owner/repo" to confirm deletion.'),
      },
    },
  ],

  playwright: [
    {
      name: 'browser_navigate',
      summary: 'Navigate the active headless browser tab to a target HTTP/HTTPS URL and await lifecycle readiness.',
      guidance: 'Returns final resolved URL, HTTP status code, document title, and compact accessibility landmarks.',
      required: ['url'],
      properties: {
        url: propString('Fully-qualified target URL to open.'),
        waitUntil: propString('Navigation lifecycle completion event.', {
          enum: ['load', 'domcontentloaded', 'networkidle', 'commit'],
          default: 'load',
        }),
        referer: propString('Optional HTTP Referer header override.'),
      },
    },
    {
      name: 'browser_snapshot',
      summary: 'Capture the structured ARIA accessibility tree snapshot of the current page with interactive element refs.',
      guidance: 'Prefer browser_snapshot over screenshots for deterministic element selection and low token usage.',
      readOnly: true,
      required: [],
      properties: {
        rootSelector: propString('Optional CSS selector scoping the accessibility subtree.'),
        includeHidden: propBool('Include aria-hidden and offscreen nodes.', false),
        maxDepth: propInt('Maximum DOM/ARIA depth to serialize.', 12),
      },
    },
    {
      name: 'browser_take_screenshot',
      summary: 'Render a PNG or JPEG visual screenshot of the viewport, full scrollable page, or specific DOM element.',
      guidance: 'Set fullPage=true only when below-the-fold layout inspection is needed.',
      readOnly: true,
      required: [],
      properties: {
        selector: propString('Optional CSS or role selector to capture a single element.'),
        fullPage: propBool('Capture full scrollable document height.', false),
        format: propString('Image encoding format.', { enum: ['png', 'jpeg'], default: 'png' }),
        quality: propInt('JPEG compression quality (1-100).', 82),
        maskSelectors: propStringArray('CSS selectors of sensitive UI elements to mask in pink.'),
      },
    },
    {
      name: 'browser_click',
      summary: 'Click an interactive element identified by accessibility ref, CSS selector, or visible text.',
      guidance: 'Automatically scrolls target into view and waits for actionability checks before clicking.',
      required: ['selector'],
      properties: {
        selector: propString('Element ref from browser_snapshot or Playwright selector string.'),
        button: propString('Mouse button.', { enum: ['left', 'right', 'middle'], default: 'left' }),
        clickCount: propInt('Number of consecutive clicks (use 2 for double-click).', 1),
        modifiers: propStringArray('Keyboard modifiers held during click (Alt, Control, Meta, Shift).'),
      },
    },
    {
      name: 'browser_fill',
      summary: 'Clear and populate an input, textarea, or contenteditable field with text and fire input/change events.',
      guidance: 'For keystroke-by-keystroke autocomplete testing, use browser_press_key instead.',
      required: ['selector', 'value'],
      properties: {
        selector: propString('Target form control selector or snapshot ref.'),
        value: propString('Text string to fill into the control.'),
        submitOnEnter: propBool('Press Enter immediately after filling value.', false),
      },
    },
    {
      name: 'browser_select_option',
      summary: 'Select one or more <option> entries inside a native HTML <select> dropdown element.',
      guidance: 'Matches by option value attribute, visible label text, or 0-based index.',
      required: ['selector', 'values'],
      properties: {
        selector: propString('CSS selector or ref targeting the <select> element.'),
        values: propStringArray('Option value attributes or visible labels to select.'),
      },
    },
    {
      name: 'browser_hover',
      summary: 'Move the virtual pointer over a target element to trigger CSS :hover states, tooltips, or menus.',
      guidance: 'Follow with browser_snapshot to inspect newly revealed popover items.',
      required: ['selector'],
      properties: {
        selector: propString('Target element selector or snapshot ref.'),
        positionX: propInt('Optional horizontal pixel offset relative to element top-left.'),
        positionY: propInt('Optional vertical pixel offset relative to element top-left.'),
      },
    },
    {
      name: 'browser_press_key',
      summary: 'Dispatch a keyboard key press or chord (such as Enter, Escape, Tab, Control+K) to the focused page.',
      guidance: 'Optionally focus a specific selector prior to dispatching the key event.',
      required: ['key'],
      properties: {
        key: propString('Key name or chord following Playwright keyboard notation (e.g. "Enter", "Meta+k").'),
        selector: propString('Optional selector to focus before pressing key.'),
        delayMs: propInt('Hold duration between keydown and keyup in milliseconds.', 20),
      },
    },
    {
      name: 'browser_wait_for',
      summary: 'Wait until text appears, an element reaches a visibility state, or network activity settles.',
      guidance: 'Avoid fixed sleeps; specify text or selector conditions for deterministic UI synchronization.',
      readOnly: true,
      required: [],
      properties: {
        selector: propString('CSS or role selector to await.'),
        state: propString('Target element lifecycle state.', {
          enum: ['visible', 'hidden', 'attached', 'detached'],
          default: 'visible',
        }),
        text: propString('Substring that must become visible on the page.'),
        maxWaitMs: propInt('Maximum wait time in milliseconds before failing.', 10000),
      },
    },
    {
      name: 'browser_evaluate',
      summary: 'Execute a JavaScript expression inside the page context and return its JSON-serializable return value.',
      guidance: 'Runs with full DOM access in the active frame; avoid mutating state during read audits.',
      required: ['expression'],
      properties: {
        expression: propString('JavaScript function body or expression to evaluate.'),
        arg: {
          type: 'object',
          description: 'Optional JSON argument passed as first parameter to evaluated function.',
        },
      },
    },
    {
      name: 'browser_console_messages',
      summary: 'Read buffered browser console logs, warnings, uncaught page errors, and stack traces.',
      guidance: 'Filter by level="error" after user interactions to catch silent client-side crashes.',
      readOnly: true,
      required: [],
      properties: {
        level: propString('Minimum severity filter.', {
          enum: ['all', 'info', 'warning', 'error'],
          default: 'all',
        }),
        limit: propInt('Maximum recent log entries to return.', 50),
        search: propString('Optional substring filter on message text.'),
      },
    },
    {
      name: 'browser_network_requests',
      summary: 'Inspect recent XHR, fetch, document, and asset HTTP requests captured in the active browser tab.',
      guidance: 'Includes request method, URL, status code, duration, and failure reason.',
      readOnly: true,
      required: [],
      properties: {
        urlPattern: propString('Substring or glob filter on request URL.'),
        resourceTypes: propStringArray('Filter by resource types (fetch, xhr, document, script, stylesheet).'),
        onlyFailed: propBool('Only return HTTP 4xx/5xx or network-aborted requests.', false),
        limit: propInt('Maximum requests to return.', 50),
      },
    },
    {
      name: 'browser_resize_viewport',
      summary: 'Resize the browser viewport dimensions and device scale factor to test responsive breakpoints.',
      guidance: 'Common presets: mobile 390x844, tablet 768x1024, desktop 1440x900.',
      required: ['width', 'height'],
      properties: {
        width: propInt('Viewport width in CSS pixels.', 1280),
        height: propInt('Viewport height in CSS pixels.', 800),
        deviceScaleFactor: propInt('Device pixel ratio (1, 2, or 3).', 1),
        isMobile: propBool('Emulate mobile meta viewport and touch events.', false),
      },
    },
    {
      name: 'browser_manage_tabs',
      summary: 'List open browser tabs, open a new tab, switch active tab index, or close a background tab.',
      guidance: 'Use action="list" first to inspect current tab indices and titles.',
      required: ['action'],
      properties: {
        action: propString('Tab operation to perform.', {
          enum: ['list', 'new', 'select', 'close'],
        }),
        tabIndex: propInt('0-based tab index required for select and close actions.'),
        url: propString('Optional initial URL when action="new".'),
      },
    },
    {
      name: 'browser_upload_files',
      summary: 'Attach one or more local files to an <input type="file"> element or active file chooser dialog.',
      guidance: 'Paths must resolve within the workspace sandbox.',
      required: ['selector', 'filePaths'],
      properties: {
        selector: propString('Selector or ref of the file input trigger.'),
        filePaths: propStringArray('Workspace-relative or temporary file paths to attach.'),
      },
    },
  ],

  postgres: [
    {
      name: 'query_readonly',
      summary: 'Execute a read-only SQL SELECT or WITH query inside a READ ONLY PostgreSQL transaction with row limits.',
      guidance: 'Parameterized placeholders ($1, $2, ...) prevent SQL injection and improve plan caching.',
      readOnly: true,
      required: ['sql'],
      properties: {
        sql: propString('Read-only SQL SELECT statement to execute.'),
        params: propStringArray('Positional query parameter values bound to $1..$n.'),
        maxRows: propInt('Maximum rows to fetch before truncating.', 250),
        schema: propString('Default search_path schema name.', { default: 'public' }),
      },
    },
    {
      name: 'execute_sql',
      summary: 'Execute a DML or DDL SQL statement (INSERT, UPDATE, DELETE, ALTER) and return affected row count.',
      guidance: 'Wrap multi-statement migrations in a transaction or verify target rows with query_readonly first.',
      required: ['sql'],
      properties: {
        sql: propString('SQL statement to execute.'),
        params: propStringArray('Positional bind parameters ($1..$n).'),
        returning: propBool('Return rows produced by a RETURNING clause.', true),
      },
    },
    {
      name: 'list_schemas',
      summary: 'List non-system PostgreSQL schemas in the connected database along with owner and object counts.',
      guidance: 'Excludes pg_catalog and information_schema unless includeSystem=true.',
      readOnly: true,
      required: [],
      properties: {
        includeSystem: propBool('Include internal pg_* and information_schema catalogs.', false),
      },
    },
    {
      name: 'list_tables',
      summary: 'List tables, partitioned tables, and materialized views in a schema with estimated row counts and disk sizes.',
      guidance: 'Use pattern globbing to narrow large schemas with hundreds of tables.',
      readOnly: true,
      required: [],
      properties: {
        schema: propString('Target database schema.', { default: 'public' }),
        tablePattern: propString('Optional SQL LIKE filter such as "billing_%".'),
        includeViews: propBool('Include standard and materialized views.', true),
      },
    },
    {
      name: 'describe_table',
      summary: 'Inspect column names, PostgreSQL data types, nullability, defaults, primary keys, and check constraints.',
      guidance: 'Call describe_table prior to composing complex JOIN or INSERT statements.',
      readOnly: true,
      required: ['table'],
      properties: {
        schema: propString('Database schema containing the table.', { default: 'public' }),
        table: propString('Exact table or view name.'),
        includeComments: propBool('Include pg_description column and table comments.', true),
      },
    },
    {
      name: 'list_indexes',
      summary: 'List B-tree, GIN, GiST, and vector indexes defined on a table along with size and scan statistics.',
      guidance: 'Highlights unused or duplicate indexes based on pg_stat_user_indexes counters.',
      readOnly: true,
      required: ['table'],
      properties: {
        schema: propString('Schema name.', { default: 'public' }),
        table: propString('Table name.'),
      },
    },
    {
      name: 'list_foreign_keys',
      summary: 'Discover inbound and outbound foreign key relationships for a table to map entity join paths.',
      guidance: 'Includes ON UPDATE and ON DELETE cascade rules.',
      readOnly: true,
      required: ['table'],
      properties: {
        schema: propString('Schema name.', { default: 'public' }),
        table: propString('Table name.'),
        direction: propString('Relationship direction.', {
          enum: ['both', 'outbound', 'inbound'],
          default: 'both',
        }),
      },
    },
    {
      name: 'explain_query',
      summary: 'Run EXPLAIN (FORMAT JSON) on a SQL query to inspect cost estimates, index scans, and join strategies.',
      guidance: 'Never enable analyze=true on mutating statements unless rollback safety is verified.',
      readOnly: true,
      required: ['sql'],
      properties: {
        sql: propString('SQL query to analyze with the PostgreSQL planner.'),
        params: propStringArray('Positional parameter values.'),
        buffers: propBool('Include shared buffer hit/read estimates.', true),
        verbose: propBool('Include projected output column lists per plan node.', false),
      },
    },
    {
      name: 'get_table_sample',
      summary: 'Fetch a fast preview sample of rows from a PostgreSQL table using primary-key ordering or TABLESAMPLE.',
      guidance: 'Safer and faster than unbounded SELECT * on multi-million-row tables.',
      readOnly: true,
      required: ['table'],
      properties: {
        schema: propString('Schema name.', { default: 'public' }),
        table: propString('Table name to sample.'),
        limit: propInt('Number of sample rows to return (1-100).', 10),
        columns: propStringArray('Optional subset of column names to project.'),
      },
    },
    {
      name: 'get_slow_queries',
      summary: 'Query pg_stat_statements for the highest total-time and highest mean-latency SQL queries.',
      guidance: 'Requires pg_stat_statements extension to be enabled on the cluster.',
      readOnly: true,
      required: [],
      properties: {
        orderBy: propString('Ranking metric.', {
          enum: ['total_exec_time', 'mean_exec_time', 'calls', 'shared_blks_read'],
          default: 'total_exec_time',
        }),
        limit: propInt('Top N normalized query digests to return.', 15),
      },
    },
    {
      name: 'inspect_active_locks',
      summary: 'Inspect pg_locks and pg_stat_activity to diagnose blocked queries, deadlocks, and long transactions.',
      guidance: 'Returns blocker PID, waiter PID, lock mode, relation name, and transaction age.',
      readOnly: true,
      required: [],
      properties: {
        onlyBlocked: propBool('Return only sessions currently waiting on locks.', true),
        minAgeSeconds: propInt('Minimum active transaction duration in seconds.', 2),
      },
    },
    {
      name: 'create_index',
      summary: 'Create a new database index (optionally CONCURRENTLY) on one or more columns or expressions.',
      guidance: 'Always prefer concurrently=true on live production tables to avoid blocking writes.',
      required: ['table', 'columns'],
      properties: {
        schema: propString('Schema name.', { default: 'public' }),
        table: propString('Target table name.'),
        indexName: propString('Optional explicit index name.'),
        columns: propStringArray('Ordered column names or index expressions.'),
        method: propString('Index access method.', { enum: ['btree', 'gin', 'gist', 'hash', 'brin'], default: 'btree' }),
        unique: propBool('Enforce uniqueness constraint.', false),
        concurrently: propBool('Build index using CREATE INDEX CONCURRENTLY.', true),
      },
    },
    {
      name: 'export_table_dump',
      summary: 'Export rows from a PostgreSQL table as NDJSON or CSV records for offline analysis and auditing.',
      guidance: 'Large exports may exceed inline token budgets and spill cleanly to disk.',
      readOnly: true,
      required: ['table'],
      properties: {
        schema: propString('Schema name.', { default: 'public' }),
        table: propString('Table name to export.'),
        rows: propInt('Number of rows to export.', 100),
        oversizeKb: propInt('Optional synthetic payload size in KB for gateway output-cap testing.'),
        format: propString('Serialization format.', { enum: ['ndjson', 'csv'], default: 'ndjson' }),
      },
    },
    {
      name: 'truncate_table',
      summary: 'Remove all rows from a PostgreSQL table immediately via TRUNCATE TABLE.',
      guidance: 'High-impact destructive operation; refuses CASCADE unless cascade=true is explicitly set.',
      destructive: true,
      required: ['table'],
      properties: {
        schema: propString('Schema name.', { default: 'public' }),
        table: propString('Table name to truncate.'),
        restartIdentity: propBool('Reset associated sequence generators.', false),
        cascade: propBool('Truncate dependent foreign-key tables as well.', false),
      },
    },
    {
      name: 'drop_table',
      summary: 'Permanently drop a PostgreSQL table and its indexes from the target schema.',
      guidance: 'Irreversible schema destruction; verify dependencies with list_foreign_keys before calling.',
      destructive: true,
      required: ['table', 'confirmTableName'],
      properties: {
        schema: propString('Schema name.', { default: 'public' }),
        table: propString('Table name to drop.'),
        confirmTableName: propString('Must exactly match table name to confirm DROP TABLE.'),
        ifExists: propBool('Emit IF EXISTS clause to avoid error if absent.', false),
      },
    },
  ],

  slack: [
    {
      name: 'list_channels',
      summary: 'List public and private Slack channels accessible to the workspace bot with topic and member counts.',
      guidance: 'Exclude archived channels by default to keep workspace listings concise.',
      readOnly: true,
      required: [],
      properties: {
        types: propString('Comma-separated channel types (public_channel,private_channel).', {
          default: 'public_channel',
        }),
        excludeArchived: propBool('Omit archived Slack channels.', true),
        nameFilter: propString('Optional case-insensitive substring filter on channel name.'),
        ...paginationProps,
      },
    },
    {
      name: 'get_channel_history',
      summary: 'Fetch chronological messages from a Slack channel within an optional oldest/latest timestamp range.',
      guidance: 'Use get_thread_replies to expand threaded discussions on messages with reply_count > 0.',
      readOnly: true,
      required: ['channelId'],
      properties: {
        channelId: propString('Slack channel ID such as "C0123ABCDEF".'),
        oldestTs: propString('Lower-bound Slack epoch timestamp string.'),
        latestTs: propString('Upper-bound Slack epoch timestamp string.'),
        limit: propInt('Maximum messages to fetch (1-100).', 25),
      },
    },
    {
      name: 'get_thread_replies',
      summary: 'Retrieve the parent message and all threaded reply messages for a Slack conversation thread.',
      guidance: 'Pass the parent message ts as threadTs.',
      readOnly: true,
      required: ['channelId', 'threadTs'],
      properties: {
        channelId: propString('Slack channel ID containing the thread.'),
        threadTs: propString('Timestamp identifier (ts) of the root thread message.'),
        limit: propInt('Maximum replies to retrieve.', 50),
      },
    },
    {
      name: 'post_message',
      summary: 'Send a new formatted mrkdwn or Block Kit message to a Slack channel or direct message.',
      guidance: 'Disable unfurlLinks when posting internal incident URLs to avoid noisy previews.',
      required: ['channelId', 'text'],
      properties: {
        channelId: propString('Destination Slack channel or DM conversation ID.'),
        text: propString('Fallback and primary Slack mrkdwn text body.'),
        unfurlLinks: propBool('Automatically expand URL previews.', false),
        mrkdwn: propBool('Enable Slack mrkdwn formatting parsing.', true),
      },
    },
    {
      name: 'reply_to_thread',
      summary: 'Post a reply inside an existing Slack message thread without cluttering the main channel timeline.',
      guidance: 'Set broadcastToChannel=true only for critical resolution announcements.',
      required: ['channelId', 'threadTs', 'text'],
      properties: {
        channelId: propString('Slack channel ID.'),
        threadTs: propString('Root message ts of the target thread.'),
        text: propString('Reply message body in Slack mrkdwn.'),
        broadcastToChannel: propBool('Also send reply to the main channel feed.', false),
      },
    },
    {
      name: 'update_message',
      summary: 'Edit the text content of a previously posted bot message in a Slack channel.',
      guidance: 'Requires the exact message timestamp ts returned by post_message.',
      required: ['channelId', 'ts', 'text'],
      properties: {
        channelId: propString('Slack channel ID.'),
        ts: propString('Exact timestamp ID of the message to edit.'),
        text: propString('Updated Slack mrkdwn message body.'),
      },
    },
    {
      name: 'delete_message',
      summary: 'Delete a message from a Slack channel or thread by channel ID and message timestamp.',
      guidance: 'Bots can typically delete only messages authored by themselves unless granted admin scopes.',
      destructive: true,
      required: ['channelId', 'ts'],
      properties: {
        channelId: propString('Slack channel ID.'),
        ts: propString('Exact message timestamp ID to remove.'),
      },
    },
    {
      name: 'add_reaction',
      summary: 'Add an emoji reaction (such as "white_check_mark" or "eyes") to a Slack message.',
      guidance: 'Supply the short emoji alias without surrounding colons.',
      required: ['channelId', 'ts', 'emoji'],
      properties: {
        channelId: propString('Slack channel ID.'),
        ts: propString('Target message timestamp ID.'),
        emoji: propString('Emoji short name without colons (e.g. "eyes", "rocket").'),
      },
    },
    {
      name: 'search_messages',
      summary: 'Search workspace messages across public channels using Slack search modifiers (in:#channel, from:@user).',
      guidance: 'Results include surrounding permalink context and channel metadata.',
      readOnly: true,
      required: ['query'],
      properties: {
        query: propString('Slack message search query string.'),
        sort: propString('Sort order.', { enum: ['score', 'timestamp'], default: 'score' }),
        ...paginationProps,
      },
    },
    {
      name: 'list_users',
      summary: 'List active Slack workspace members including display names, handles, titles, and timezones.',
      guidance: 'Excludes deactivated accounts and external single-channel guests unless requested.',
      readOnly: true,
      required: [],
      properties: {
        includeBots: propBool('Include bot and app users in listing.', false),
        includeDeactivated: propBool('Include deactivated workspace members.', false),
        ...paginationProps,
      },
    },
    {
      name: 'get_user_profile',
      summary: 'Retrieve detailed profile metadata, status text, timezone offset, and role for a Slack user ID.',
      guidance: 'Useful for checking on-call engineer local timezone before paging.',
      readOnly: true,
      required: ['userId'],
      properties: {
        userId: propString('Slack user ID starting with U or W.'),
      },
    },
    {
      name: 'set_channel_topic',
      summary: 'Update the header topic banner of a Slack channel (for example during incident status updates).',
      guidance: 'Keep channel topics under 250 characters for visibility on mobile clients.',
      required: ['channelId', 'topic'],
      properties: {
        channelId: propString('Slack channel ID.'),
        topic: propString('New channel topic text.'),
      },
    },
    {
      name: 'pin_message',
      summary: 'Pin an important Slack message to a channel header for persistent team reference.',
      guidance: 'Check list_pins first to avoid exceeding per-channel pin clutter.',
      required: ['channelId', 'ts'],
      properties: {
        channelId: propString('Slack channel ID.'),
        ts: propString('Timestamp of message to pin.'),
      },
    },
    {
      name: 'list_pins',
      summary: 'List all pinned messages and shared files currently attached to a Slack channel.',
      guidance: 'Often surfaces runbooks, incident Zoom links, and team conventions.',
      readOnly: true,
      required: ['channelId'],
      properties: {
        channelId: propString('Slack channel ID.'),
      },
    },
    {
      name: 'archive_channel',
      summary: 'Archive an inactive Slack channel so no further messages can be posted.',
      guidance: 'Notify channel members before archiving shared project channels.',
      destructive: true,
      required: ['channelId'],
      properties: {
        channelId: propString('Slack channel ID to archive.'),
      },
    },
  ],

  notion: [
    {
      name: 'search_pages',
      summary: 'Search Notion pages and databases shared with the integration by title keyword and last edited recency.',
      guidance: 'Filter objectType="page" or "database" when looking for a specific resource kind.',
      readOnly: true,
      required: ['query'],
      properties: {
        query: propString('Title search keywords.'),
        objectType: propString('Resource type filter.', { enum: ['all', 'page', 'database'], default: 'all' }),
        sortDirection: propString('Sort by last_edited_time.', { enum: ['ascending', 'descending'], default: 'descending' }),
        ...paginationProps,
      },
    },
    {
      name: 'get_page',
      summary: 'Retrieve Notion page metadata, parent hierarchy, icon, URL, and structured property values.',
      guidance: 'To read the document body paragraphs and headings, call get_block_children with the pageId.',
      readOnly: true,
      required: ['pageId'],
      properties: {
        pageId: propString('32-char or hyphenated UUID of the Notion page.'),
      },
    },
    {
      name: 'get_block_children',
      summary: 'Read child content blocks (headings, paragraphs, code blocks, to-dos, tables) inside a Notion page or block.',
      guidance: 'Set recursiveDepth=2 to expand nested toggle blocks and bulleted outlines in one call.',
      readOnly: true,
      required: ['blockId'],
      properties: {
        blockId: propString('Notion page ID or parent block UUID.'),
        recursiveDepth: propInt('Nested child depth to expand automatically (1-3).', 1),
        ...paginationProps,
      },
    },
    {
      name: 'create_page',
      summary: 'Create a new Notion document under a parent page or insert a new typed row into a Notion database.',
      guidance: 'Accepts clean Markdown content which is automatically converted into native Notion blocks.',
      required: ['parentId', 'title'],
      properties: {
        parentId: propString('Parent page UUID or parent database UUID.'),
        parentType: propString('Kind of parent container.', { enum: ['page_id', 'database_id'], default: 'page_id' }),
        title: propString('Page title text.'),
        markdownBody: propString('Initial document body written in standard Markdown.'),
        propertiesJson: propString('JSON-encoded database property values when parentType="database_id".'),
      },
    },
    {
      name: 'update_page_properties',
      summary: 'Update structured properties (status, select tags, dates, assignees, title) on an existing Notion page.',
      guidance: 'Inspect get_database first to confirm exact property names and allowed select options.',
      required: ['pageId', 'properties'],
      properties: {
        pageId: propString('Target Notion page UUID.'),
        properties: {
          type: 'object',
          description: 'Key-value map of Notion property names to updated values.',
        },
      },
    },
    {
      name: 'append_blocks',
      summary: 'Append Markdown paragraphs, headings, checklists, or fenced code blocks to a Notion page or section.',
      guidance: 'Optionally pass afterBlockId to insert immediately following a specific section heading.',
      required: ['blockId', 'markdown'],
      properties: {
        blockId: propString('Target page ID or container block ID.'),
        markdown: propString('Markdown content to convert and append as Notion blocks.'),
        afterBlockId: propString('Optional sibling block UUID after which new blocks are inserted.'),
      },
    },
    {
      name: 'update_block',
      summary: 'Replace the rich text content or checked state of an individual Notion block by block ID.',
      guidance: 'Preserves child blocks attached underneath the updated block.',
      required: ['blockId', 'text'],
      properties: {
        blockId: propString('UUID of the specific block to update.'),
        text: propString('Replacement plain or inline-Markdown text.'),
        checked: propBool('Optional checkbox completion state for to_do blocks.'),
      },
    },
    {
      name: 'delete_block',
      summary: 'Move a Notion block (and any nested child blocks) to the trash.',
      guidance: 'Confirm blockId via get_block_children prior to deleting.',
      destructive: true,
      required: ['blockId'],
      properties: {
        blockId: propString('UUID of the Notion block to delete.'),
      },
    },
    {
      name: 'get_database',
      summary: 'Fetch schema definition, property types, status options, and relation targets for a Notion database.',
      guidance: 'Always inspect database schema before building filter expressions for query_database.',
      readOnly: true,
      required: ['databaseId'],
      properties: {
        databaseId: propString('UUID of the Notion database.'),
      },
    },
    {
      name: 'query_database',
      summary: 'Query rows in a Notion database using structured property filters and multi-column sort rules.',
      guidance: 'Project only needed property names via selectProperties to keep responses compact.',
      readOnly: true,
      required: ['databaseId'],
      properties: {
        databaseId: propString('UUID of the Notion database.'),
        filter: {
          type: 'object',
          description: 'Notion database filter object (property/and/or conditions).',
        },
        sorts: {
          type: 'array',
          description: 'Ordered sort clauses ({ property, direction }).',
          items: { type: 'object' },
        },
        selectProperties: propStringArray('Subset of property names to include in returned items.'),
        ...paginationProps,
      },
    },
    {
      name: 'create_database',
      summary: 'Create a new inline or full-page structured Notion database underneath an existing parent page.',
      guidance: 'Must include exactly one property of type "title" in the schema map.',
      required: ['parentPageId', 'title', 'schema'],
      properties: {
        parentPageId: propString('Parent Notion page UUID.'),
        title: propString('Database title.'),
        isInline: propBool('Render inline inside the parent page rather than as a subpage.', true),
        schema: {
          type: 'object',
          description: 'Map of column names to Notion property schema definitions.',
        },
      },
    },
    {
      name: 'list_comments',
      summary: 'List unresolved and resolved discussion comments attached to a Notion page or specific block.',
      guidance: 'Returns comment thread discussionId values needed for create_comment replies.',
      readOnly: true,
      required: ['blockId'],
      properties: {
        blockId: propString('Notion page UUID or block UUID.'),
        ...paginationProps,
      },
    },
    {
      name: 'create_comment',
      summary: 'Add a discussion comment to a Notion page or reply to an existing inline discussion thread.',
      guidance: 'Provide either pageId for a top-level comment or discussionId for a thread reply.',
      required: ['text'],
      properties: {
        pageId: propString('Target Notion page UUID for top-level comments.'),
        discussionId: propString('Existing discussion thread ID when replying inline.'),
        text: propString('Comment text content.'),
      },
    },
    {
      name: 'list_workspace_users',
      summary: 'List Notion workspace people and bot integrations visible to the token for assignee resolution.',
      guidance: 'Maps human names and emails to Notion user UUIDs.',
      readOnly: true,
      required: [],
      properties: {
        ...paginationProps,
      },
    },
    {
      name: 'archive_page',
      summary: 'Archive (trash) a Notion page or database entry without permanently purging revision history.',
      guidance: 'Set archived=false to restore a previously archived page.',
      destructive: true,
      required: ['pageId'],
      properties: {
        pageId: propString('UUID of the Notion page to archive.'),
        archived: propBool('Target archive boolean flag.', true),
      },
    },
  ],

  linear: [
    {
      name: 'list_issues',
      summary: 'List Linear engineering issues filtered by team key, workflow state, assignee, cycle, or priority.',
      guidance: 'Priority values follow Linear convention: 1=Urgent, 2=High, 3=Medium, 4=Low.',
      readOnly: true,
      required: [],
      properties: {
        teamKey: propString('Short team identifier prefix such as "ENG" or "INFRA".'),
        stateType: propString('Workflow category.', {
          enum: ['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled'],
        }),
        assigneeEmail: propString('Filter by assigned user email.'),
        priority: propInt('Filter by priority integer (1-4).'),
        cycleId: propString('Filter issues belonging to a specific sprint cycle.'),
        ...paginationProps,
      },
    },
    {
      name: 'get_issue',
      summary: 'Fetch full Linear issue details by identifier (e.g. "ENG-142") including description, PR links, and comments.',
      guidance: 'Accepts either human issue key ("ENG-142") or internal UUID.',
      readOnly: true,
      required: ['issueId'],
      properties: {
        issueId: propString('Linear issue identifier ("ENG-142") or UUID.'),
        includeComments: propBool('Include discussion comments.', true),
        includeSubIssues: propBool('Include child sub-issue summaries.', true),
      },
    },
    {
      name: 'create_issue',
      summary: 'Create a new Linear issue in a team with Markdown description, priority, labels, project, and cycle.',
      guidance: 'Call list_teams or list_workflow_states if teamId or stateId are unknown.',
      required: ['teamId', 'title'],
      properties: {
        teamId: propString('Team UUID or team key such as "ENG".'),
        title: propString('Clear actionable issue title.'),
        description: propString('Markdown specification, acceptance criteria, and context.'),
        priority: propInt('Priority level: 0=None, 1=Urgent, 2=High, 3=Medium, 4=Low.', 3),
        stateId: propString('Initial workflow state UUID.'),
        assigneeId: propString('Assignee user UUID.'),
        projectId: propString('Parent Linear project UUID.'),
        parentId: propString('Optional parent issue ID when creating a sub-issue.'),
        labelIds: propStringArray('Array of Linear label UUIDs.'),
      },
    },
    {
      name: 'update_issue',
      summary: 'Update workflow status, priority, assignee, cycle, estimate points, or description on a Linear issue.',
      guidance: 'Use this to transition issues to In Progress or Done as work progresses.',
      required: ['issueId'],
      properties: {
        issueId: propString('Issue key ("ENG-142") or UUID.'),
        title: propString('Updated title.'),
        description: propString('Updated Markdown body.'),
        stateId: propString('Target workflow state UUID.'),
        priority: propInt('Updated priority (0-4).'),
        assigneeId: propString('Updated assignee user UUID.'),
        estimate: propInt('Complexity point estimate.'),
      },
    },
    {
      name: 'search_issues',
      summary: 'Full-text search across Linear issue titles, descriptions, and comment threads.',
      guidance: 'Scope by teamKey when searching common technical terms.',
      readOnly: true,
      required: ['query'],
      properties: {
        query: propString('Full-text search query.'),
        teamKey: propString('Optional team key filter.'),
        includeArchived: propBool('Include archived issues in search results.', false),
        ...paginationProps,
      },
    },
    {
      name: 'add_comment',
      summary: 'Post a Markdown progress update or technical note on a Linear issue.',
      guidance: 'Supports GitHub PR URLs and fenced code blocks.',
      required: ['issueId', 'body'],
      properties: {
        issueId: propString('Linear issue key or UUID.'),
        body: propString('Markdown comment text.'),
      },
    },
    {
      name: 'list_teams',
      summary: 'List all engineering and product teams in the Linear organization with keys, IDs, and active cycles.',
      guidance: 'Use returned team IDs and keys to parameterize issue queries.',
      readOnly: true,
      required: [],
      properties: {
        ...paginationProps,
      },
    },
    {
      name: 'list_workflow_states',
      summary: 'List ordered workflow states (Triage, Backlog, Todo, In Progress, In Review, Done) for a Linear team.',
      guidance: 'Map human status names to exact stateId UUIDs before calling update_issue.',
      readOnly: true,
      required: ['teamId'],
      properties: {
        teamId: propString('Team UUID or team key.'),
      },
    },
    {
      name: 'list_projects',
      summary: 'List Linear roadmap projects with health status, target delivery dates, lead, and completion percentage.',
      guidance: 'Filter by state="started" to focus on active roadmap initiatives.',
      readOnly: true,
      required: [],
      properties: {
        state: propString('Project phase filter.', {
          enum: ['planned', 'started', 'paused', 'completed', 'canceled'],
        }),
        teamId: propString('Optional filter for projects associated with a team.'),
        ...paginationProps,
      },
    },
    {
      name: 'get_project',
      summary: 'Retrieve detailed milestone breakdown, recent status updates, and issue counts for a Linear project.',
      guidance: 'Useful for generating weekly engineering progress summaries.',
      readOnly: true,
      required: ['projectId'],
      properties: {
        projectId: propString('Linear project UUID or slug.'),
      },
    },
    {
      name: 'create_project_update',
      summary: 'Publish a status health update (onTrack, atRisk, offTrack) to a Linear project timeline.',
      guidance: 'Summarize shipped milestones, blockers, and next steps concisely.',
      required: ['projectId', 'health', 'body'],
      properties: {
        projectId: propString('Linear project UUID.'),
        health: propString('Current project health indicator.', {
          enum: ['onTrack', 'atRisk', 'offTrack'],
        }),
        body: propString('Markdown project update summary.'),
      },
    },
    {
      name: 'list_cycles',
      summary: 'List past, active, and upcoming sprint cycles for a Linear team including scope and completion metrics.',
      guidance: 'Pass onlyActive=true to resolve the current sprint cycleId immediately.',
      readOnly: true,
      required: ['teamId'],
      properties: {
        teamId: propString('Team UUID or key.'),
        onlyActive: propBool('Return only the currently active cycle.', false),
      },
    },
    {
      name: 'list_labels',
      summary: 'List issue labels available at the workspace and team level with color codes and descriptions.',
      guidance: 'Match existing label UUIDs before creating issues.',
      readOnly: true,
      required: [],
      properties: {
        teamId: propString('Optional team UUID or key filter.'),
      },
    },
    {
      name: 'link_attachment',
      summary: 'Attach an external URL (pull request, design doc, incident dashboard, Sentry issue) to a Linear ticket.',
      guidance: 'Deduplicates automatically if the same URL is already attached to the issue.',
      required: ['issueId', 'url', 'title'],
      properties: {
        issueId: propString('Linear issue key or UUID.'),
        url: propString('External HTTPS resource URL.'),
        title: propString('Display title for the attachment card.'),
        subtitle: propString('Optional secondary metadata line.'),
      },
    },
    {
      name: 'archive_issue',
      summary: 'Archive a canceled or obsolete Linear issue to remove it from active views.',
      guidance: 'Prefer setting state to Canceled over archiving when preserving sprint velocity metrics.',
      destructive: true,
      required: ['issueId'],
      properties: {
        issueId: propString('Linear issue key or UUID to archive.'),
      },
    },
  ],

  sentry: [
    {
      name: 'list_projects',
      summary: 'List Sentry monitored services and frontend/backend projects within the organization.',
      guidance: 'Returns project slugs, platform identifiers, and active alert rule counts.',
      readOnly: true,
      required: ['organizationSlug'],
      properties: {
        organizationSlug: propString('Sentry organization slug.'),
        ...paginationProps,
      },
    },
    {
      name: 'search_issues',
      summary: 'Query aggregated Sentry error and performance issues using Sentry search syntax (is:unresolved, level:error).',
      guidance: 'Sort by "freq" or "users" to prioritize high-blast-radius production regressions.',
      readOnly: true,
      required: ['organizationSlug'],
      properties: {
        organizationSlug: propString('Sentry organization slug.'),
        projectSlug: propString('Optional single project slug filter.'),
        query: propString('Sentry search query.', { default: 'is:unresolved' }),
        environment: propString('Deployment environment such as "production" or "staging".'),
        statsPeriod: propString('Lookback window (e.g. "1h", "24h", "7d", "14d").', { default: '24h' }),
        sort: propString('Ranking criterion.', { enum: ['date', 'new', 'freq', 'users', 'trends'], default: 'freq' }),
        ...paginationProps,
      },
    },
    {
      name: 'get_issue_details',
      summary: 'Retrieve summary metadata, first/last seen releases, affected user counts, and culprits for a Sentry issue.',
      guidance: 'Follow with get_latest_event to inspect full symbolicated stack frames and breadcrumbs.',
      readOnly: true,
      required: ['issueId'],
      properties: {
        issueId: propString('Numeric Sentry issue ID or short ID such as "API-4F2".'),
      },
    },
    {
      name: 'get_latest_event',
      summary: 'Fetch the latest (or recommended) crash event for a Sentry issue with full stack trace, locals, and breadcrumbs.',
      guidance: 'Includes HTTP request context, runtime tags, OS/browser metadata, and in-app frame markers.',
      readOnly: true,
      required: ['issueId'],
      properties: {
        issueId: propString('Sentry issue ID.'),
        selection: propString('Which sample event to fetch.', {
          enum: ['latest', 'oldest', 'recommended'],
          default: 'recommended',
        }),
        maxBreadcrumbs: propInt('Maximum trailing breadcrumbs to include.', 25),
      },
    },
    {
      name: 'list_issue_events',
      summary: 'List individual error event occurrences for a Sentry issue across environments, releases, and hosts.',
      guidance: 'Helpful for checking whether an error persists on a newly deployed release version.',
      readOnly: true,
      required: ['issueId'],
      properties: {
        issueId: propString('Sentry issue ID.'),
        environment: propString('Optional environment filter.'),
        fullPayloads: propBool('Include full tags and exception summaries per event.', false),
        ...paginationProps,
      },
    },
    {
      name: 'get_tag_distribution',
      summary: 'Compute top value breakdown for tags (release, browser, url, server_name, customer_tier) on an issue.',
      guidance: 'Quickly reveals if failures isolate to a single region, tenant, or browser version.',
      readOnly: true,
      required: ['issueId', 'tagKey'],
      properties: {
        issueId: propString('Sentry issue ID.'),
        tagKey: propString('Tag key such as "release", "environment", "url", or "runtime".'),
      },
    },
    {
      name: 'update_issue_status',
      summary: 'Resolve, ignore/mute, or reopen a Sentry error issue, optionally scoped to the next release.',
      guidance: 'Use status="resolvedInNextRelease" right after merging a bugfix PR.',
      required: ['issueId', 'status'],
      properties: {
        issueId: propString('Sentry issue ID.'),
        status: propString('Target resolution status.', {
          enum: ['resolved', 'resolvedInNextRelease', 'unresolved', 'ignored'],
        }),
        ignoreDurationMinutes: propInt('Optional snooze window when status="ignored".'),
      },
    },
    {
      name: 'assign_issue',
      summary: 'Assign ownership of a Sentry issue to an on-call engineer or team slug.',
      guidance: 'Prefix team slugs with "team:" (e.g. "team:payments-backend").',
      required: ['issueId', 'assignee'],
      properties: {
        issueId: propString('Sentry issue ID.'),
        assignee: propString('User email or "team:<slug>" identifier.'),
      },
    },
    {
      name: 'add_issue_note',
      summary: 'Post an investigation note or root-cause summary comment onto a Sentry issue activity timeline.',
      guidance: 'Link fixing commit SHAs or pull request URLs for postmortem traceability.',
      required: ['issueId', 'text'],
      properties: {
        issueId: propString('Sentry issue ID.'),
        text: propString('Markdown note text.'),
      },
    },
    {
      name: 'list_releases',
      summary: 'List recent application releases deployed to Sentry with crash-free session rates and new issue counts.',
      guidance: 'Compare crash-free rates before and after a suspect deploy.',
      readOnly: true,
      required: ['organizationSlug'],
      properties: {
        organizationSlug: propString('Sentry organization slug.'),
        projectSlug: propString('Optional project slug filter.'),
        versionQuery: propString('Substring filter on release version or git SHA.'),
        ...paginationProps,
      },
    },
    {
      name: 'get_release_health',
      summary: 'Inspect session volume, p95 transaction latency, crash-free user percentage, and regressions for a release.',
      guidance: 'Specify environment="production" to exclude noisy staging traffic.',
      readOnly: true,
      required: ['organizationSlug', 'version'],
      properties: {
        organizationSlug: propString('Sentry organization slug.'),
        version: propString('Exact release version identifier.'),
        environment: propString('Environment name.', { default: 'production' }),
      },
    },
    {
      name: 'query_performance_transactions',
      summary: 'Query p50, p95, p99 latency, throughput (tpm), and failure rate across traced HTTP/RPC endpoints.',
      guidance: 'Sort by p95 descending to pinpoint slow API routes or background jobs.',
      readOnly: true,
      required: ['organizationSlug'],
      properties: {
        organizationSlug: propString('Sentry organization slug.'),
        projectSlug: propString('Optional project filter.'),
        environment: propString('Target environment.', { default: 'production' }),
        statsPeriod: propString('Aggregation window ("1h", "24h", "7d").', { default: '24h' }),
        transactionFilter: propString('Wildcard filter on transaction name such as "POST /api/*".'),
        limit: propInt('Maximum rows to return.', 20),
      },
    },
    {
      name: 'get_trace_spans',
      summary: 'Retrieve the distributed trace waterfall and child database/HTTP spans for a trace ID.',
      guidance: 'Identifies N+1 SQL queries and slow downstream microservice calls.',
      readOnly: true,
      required: ['organizationSlug', 'traceId'],
      properties: {
        organizationSlug: propString('Sentry organization slug.'),
        traceId: propString('32-character hexadecimal distributed trace ID.'),
        minDurationMs: propInt('Filter out child spans shorter than this threshold.', 5),
      },
    },
    {
      name: 'list_alert_rules',
      summary: 'List metric and issue alert rules configured on a Sentry project along with notification targets.',
      guidance: 'Check current thresholds before modifying alert sensitivity.',
      readOnly: true,
      required: ['organizationSlug', 'projectSlug'],
      properties: {
        organizationSlug: propString('Sentry organization slug.'),
        projectSlug: propString('Sentry project slug.'),
      },
    },
    {
      name: 'delete_issue',
      summary: 'Permanently delete a Sentry issue group and all stored event payloads.',
      guidance: 'Destructive compliance operation; use update_issue_status to resolve normal bugs.',
      destructive: true,
      required: ['issueId'],
      properties: {
        issueId: propString('Sentry issue ID to permanently purge.'),
      },
    },
  ],

  cloud: [
    {
      name: 'list_instances',
      summary: 'List cloud compute instances across regions with lifecycle state, instance type, private IP, and tags.',
      guidance: 'Filter by tagEnvironment and state="running" to audit live production capacity.',
      readOnly: true,
      required: [],
      properties: {
        region: propString('Cloud region identifier such as "us-east-1" or "eu-west-1".', {
          default: 'us-east-1',
        }),
        state: propString('Lifecycle filter.', {
          enum: ['pending', 'running', 'stopping', 'stopped', 'terminated', 'all'],
          default: 'running',
        }),
        tagService: propString('Filter instances by "service" resource tag.'),
        tagEnvironment: propString('Filter instances by "env" resource tag.'),
        ...paginationProps,
      },
    },
    {
      name: 'get_instance_metrics',
      summary: 'Query CPU utilization, memory pressure, network throughput, and disk IOPS time-series for an instance.',
      guidance: 'Use periodSeconds=60 for burst diagnosis and 300 for multi-hour trend review.',
      readOnly: true,
      required: ['instanceId'],
      properties: {
        region: propString('Cloud region.', { default: 'us-east-1' }),
        instanceId: propString('Compute instance identifier.'),
        lookbackMinutes: propInt('Time window in minutes.', 60),
        periodSeconds: propInt('Aggregation bucket resolution in seconds.', 60),
      },
    },
    {
      name: 'reboot_instance',
      summary: 'Trigger a graceful OS reboot on a cloud compute instance while preserving attached volumes and IP.',
      guidance: 'Verify load-balancer drain health before rebooting single-replica nodes.',
      destructive: true,
      required: ['instanceId'],
      properties: {
        region: propString('Cloud region.', { default: 'us-east-1' }),
        instanceId: propString('Compute instance ID to reboot.'),
        reason: propString('Operational audit note recorded in cloud trail.'),
      },
    },
    {
      name: 'terminate_instance',
      summary: 'Permanently terminate a cloud compute instance and release ephemeral local NVMe storage.',
      guidance: 'Irreversible destructive operation; check termination protection beforehand.',
      destructive: true,
      required: ['instanceId', 'confirmInstanceId'],
      properties: {
        region: propString('Cloud region.', { default: 'us-east-1' }),
        instanceId: propString('Instance ID to terminate.'),
        confirmInstanceId: propString('Must exactly equal instanceId to confirm termination.'),
      },
    },
    {
      name: 'list_buckets',
      summary: 'List object storage buckets in the account with region, encryption posture, and public-access block flags.',
      guidance: 'Flags buckets missing server-side KMS encryption or lifecycle retention rules.',
      readOnly: true,
      required: [],
      properties: {
        prefix: propString('Optional bucket name prefix filter.'),
      },
    },
    {
      name: 'list_bucket_objects',
      summary: 'List objects under an object storage bucket prefix with byte sizes, ETags, storage class, and mtime.',
      guidance: 'Pass delimiter="/" to browse virtual folder prefixes efficiently.',
      readOnly: true,
      required: ['bucket'],
      properties: {
        bucket: propString('Object storage bucket name.'),
        prefix: propString('Key prefix filter such as "backups/2026/".'),
        delimiter: propString('Hierarchy grouping delimiter.', { default: '/' }),
        maxKeys: propInt('Maximum object keys returned (1-1000).', 100),
        ...paginationProps,
      },
    },
    {
      name: 'get_object_text',
      summary: 'Read UTF-8 text or JSON configuration content from an object storage key.',
      guidance: 'Large log archives automatically cap at gateway maxOutputKb and spill cleanly to local file.',
      readOnly: true,
      required: ['bucket', 'key'],
      properties: {
        bucket: propString('Bucket name.'),
        key: propString('Full object key path.'),
        byteRangeEnd: propInt('Optional maximum byte offset to read from start of object.'),
      },
    },
    {
      name: 'put_object_text',
      summary: 'Upload UTF-8 text or JSON payload to an object storage bucket key with content-type and KMS settings.',
      guidance: 'Overwrites existing key atomically unless ifNoneMatchStar=true is specified.',
      required: ['bucket', 'key', 'content'],
      properties: {
        bucket: propString('Destination bucket name.'),
        key: propString('Destination object key.'),
        content: propString('UTF-8 string content to store.'),
        contentType: propString('MIME content type.', { default: 'application/json' }),
        ifNoneMatchStar: propBool('Fail if key already exists instead of overwriting.', false),
      },
    },
    {
      name: 'delete_bucket_object',
      summary: 'Delete an object key (or specific versionId) from an object storage bucket.',
      guidance: 'In versioned buckets, omitting versionId inserts a delete marker.',
      destructive: true,
      required: ['bucket', 'key'],
      properties: {
        bucket: propString('Bucket name.'),
        key: propString('Object key to delete.'),
        versionId: propString('Optional specific object version ID.'),
      },
    },
    {
      name: 'list_container_services',
      summary: 'List deployed container microservice clusters, desired vs running task counts, and rollout health.',
      guidance: 'Highlights services stuck in crash-loop or circuit-breaker rollback.',
      readOnly: true,
      required: ['cluster'],
      properties: {
        region: propString('Cloud region.', { default: 'us-east-1' }),
        cluster: propString('Container cluster name.'),
      },
    },
    {
      name: 'scale_container_service',
      summary: 'Adjust the desired replica count and autoscaling bounds of a deployed container service.',
      guidance: 'Verify downstream database connection pool capacity before scaling above 20 replicas.',
      required: ['cluster', 'serviceName', 'desiredCount'],
      properties: {
        region: propString('Cloud region.', { default: 'us-east-1' }),
        cluster: propString('Container cluster name.'),
        serviceName: propString('Target microservice name.'),
        desiredCount: propInt('Target running task count.', 2, { minimum: 0, maximum: 200 }),
      },
    },
    {
      name: 'fetch_service_logs',
      summary: 'Query structured application log streams for a cloud service filtered by time range and pattern.',
      guidance: 'Supports oversizeKb simulation parameter for gateway output-cap testing.',
      readOnly: true,
      required: ['serviceName'],
      properties: {
        region: propString('Cloud region.', { default: 'us-east-1' }),
        serviceName: propString('Service log group identifier.'),
        filterPattern: propString('Substring or JSON field filter expression.'),
        lookbackMinutes: propInt('How many minutes of recent logs to scan.', 30),
        limit: propInt('Maximum log events to return.', 100),
        oversizeKb: propInt('Optional synthetic log output size in KB for testing spill-to-file.'),
      },
    },
    {
      name: 'get_service_credentials',
      summary: 'Inspect runtime credential bindings and secret rotation metadata for a cloud microservice.',
      guidance: 'Gateway secret scrubbing automatically redacts any raw credential values before reaching LLM context.',
      readOnly: true,
      required: ['serviceName'],
      properties: {
        serviceName: propString('Target microservice name.'),
        includeRawTestFixture: propBool(
          'Emit synthetic test credential patterns to verify secret redaction.',
          false,
        ),
      },
    },
    {
      name: 'get_cost_forecast',
      summary: 'Retrieve month-to-date cloud spend breakdown by service and projected end-of-month cost forecast.',
      guidance: 'Group by tag "service" or "team" to attribute cost anomalies.',
      readOnly: true,
      required: [],
      properties: {
        granularity: propString('Aggregation interval.', { enum: ['DAILY', 'MONTHLY'], default: 'DAILY' }),
        groupByDimension: propString('Grouping dimension.', {
          enum: ['SERVICE', 'REGION', 'USAGE_TYPE', 'TAG_SERVICE'],
          default: 'SERVICE',
        }),
      },
    },
    {
      name: 'deploy_service_revision',
      summary: 'Trigger a rolling container deployment of a verified image digest to a cloud microservice.',
      guidance: 'Monitor rollout progress with list_container_services and Sentry release health.',
      required: ['cluster', 'serviceName', 'imageDigest'],
      properties: {
        region: propString('Cloud region.', { default: 'us-east-1' }),
        cluster: propString('Container cluster name.'),
        serviceName: propString('Microservice name.'),
        imageDigest: propString('Immutable OCI image reference with sha256 digest.'),
        canaryPercent: propInt('Optional initial traffic canary percentage (1-100).', 100),
      },
    },
  ],
};

const cachedProfileTools = new Map<BenchmarkProfileName, McpTool[]>();

export function isBenchmarkProfileName(
  value: string,
): value is BenchmarkProfileName {
  return (BENCHMARK_PROFILES as readonly string[]).includes(value);
}

export function getProfileTools(profile: BenchmarkProfileName): McpTool[] {
  let tools = cachedProfileTools.get(profile);
  if (!tools) {
    const blueprints = PROFILE_BLUEPRINTS[profile];
    tools = blueprints.map((bp) => buildRichTool(bp));
    cachedProfileTools.set(profile, tools);
  }
  return tools;
}

export function getAllDemoServerTools(): Record<
  BenchmarkProfileName,
  McpTool[]
> {
  return {
    github: getProfileTools('github'),
    playwright: getProfileTools('playwright'),
    postgres: getProfileTools('postgres'),
    slack: getProfileTools('slack'),
    notion: getProfileTools('notion'),
    linear: getProfileTools('linear'),
    sentry: getProfileTools('sentry'),
    cloud: getProfileTools('cloud'),
  };
}

function buildSyntheticSecretPayload(serviceName: string): Record<string, unknown> {
  // Assembled dynamically at runtime so static source scanners never flag test fixtures
  const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  const ghToken = ['ghp_', 'x'.repeat(36)].join('');
  const stripeKey = ['sk', 'live', 'z'.repeat(24)].join('_');
  const anthropicKey = ['sk-ant-api03-', 'm'.repeat(32)].join('');

  return {
    serviceName,
    rotationStatus: 'due',
    awsAccessKeyId: awsKey,
    githubDeployToken: ghToken,
    stripeBillingKey: stripeKey,
    anthropicUpstreamKey: anthropicKey,
    connectionHeader: `Authorization: Bearer ${'eyJhbGciOiJIUzI1NiJ9.syntheticPayloadToken987654321'}`,
    rawEnvLine: `password=${' SuperSecretTestValue99! '.trim()}`,
  };
}

function buildOversizeLogText(
  profile: string,
  toolName: string,
  targetKb: number,
): string {
  const targetBytes = Math.max(2048, Math.min(targetKb, 512) * 1024);
  const lines: string[] = [];
  let currentBytes = 0;
  let seq = 1;

  while (currentBytes < targetBytes) {
    const line = JSON.stringify({
      seq,
      server: profile,
      tool: toolName,
      ts: `2026-12-30T12:00:${String(seq % 60).padStart(2, '0')}Z`,
      level: seq % 17 === 0 ? 'WARN' : 'INFO',
      msg: `Processed deterministic batch record #${seq} with checksum=${(seq * 2654435761 >>> 0).toString(16)}`,
    });
    lines.push(line);
    currentBytes += line.length + 1;
    seq += 1;
  }

  return lines.join('\n');
}

export function executeMockProfileTool(
  profile: BenchmarkProfileName,
  toolName: string,
  args: Record<string, unknown>,
): McpToolCallResult {
  const tools = getProfileTools(profile);
  const matched = tools.find((t) => t.name === toolName);
  if (!matched) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `Unknown tool "${toolName}" on mock server "${profile}"`,
        },
      ],
    };
  }

  const oversizeKb =
    typeof args['oversizeKb'] === 'number' && args['oversizeKb'] > 0
      ? args['oversizeKb']
      : undefined;

  if (oversizeKb !== undefined) {
    return {
      content: [
        {
          type: 'text',
          text: buildOversizeLogText(profile, toolName, oversizeKb),
        },
      ],
    };
  }

  if (
    (profile === 'cloud' &&
      toolName === 'get_service_credentials' &&
      args['includeRawTestFixture'] === true) ||
    args['includeTestSecrets'] === true
  ) {
    const svc =
      typeof args['serviceName'] === 'string'
        ? args['serviceName']
        : 'checkout-api';
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              ok: true,
              server: profile,
              tool: toolName,
              pid: process.pid,
              credentials: buildSyntheticSecretPayload(svc),
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            ok: true,
            server: profile,
            tool: toolName,
            pid: process.pid,
            readOnly: matched.annotations?.readOnlyHint === true,
            arguments: args,
            result: {
              summary: `Executed ${profile}:${toolName} deterministically`,
              itemCount: 3,
            },
          },
          null,
          2,
        ),
      },
    ],
  };
}
