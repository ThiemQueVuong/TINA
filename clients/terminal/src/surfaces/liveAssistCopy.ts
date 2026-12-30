export type LiveAssistLocale = "en" | "vi";

export interface LiveAssistCopy {
  goal: string;
  goalKicker: string;
  setGoal: string;
  noGoalTasksLine: (count: number) => string;
  noGoalEmpty: string;
  outcomeAgendasDone: (count: number) => string;
  outcomeOpenQuestions: (count: number) => string;
  outcomeOpen: (count: number) => string;
  outcomeTasks: (count: number) => string;
  outcomeClaimsTopics: (claims: number, topics: number) => string;
  agendaPreviewOpenQ: (count: number) => string;
  agendaPreviewOpenT: (count: number) => string;
  agendaPreviewClaims: (count: number) => string;
  agendaPreviewTopics: (count: number) => string;
  readonlyTitle: string;
  finalSnapshot: string;
  incompleteSnapshot: string;
  add: string;
  cancel: string;
  save: string;
  export: string;
  exportAria: string;
  snapshot: string;
  snapshotFull: string;
  meetingSummary: string;
  meetingSoFar: string;
  currentDiscussion: string;
  summaryTab: string;
  soFarTab: string;
  currentTopicTab: string;
  copy: string;
  copied: string;
  copySummaryAria: string;
  copiedSummaryAria: string;
  updatingFromSpeech: string;
  currentFocus: string;
  quickCheck: string;
  searchPlaceholder: string;
  filterAll: string;
  filterReview: string;
  filterOpen: string;
  filterItemsAria: string;
  filterTypeAria: string;
  itemsLayoutAria: string;
  clearFilters: string;
  showingItemsCount: (shown: number, total: number) => string;
  allTypes: string;
  grouped: string;
  timeline: string;
  agenda: string;
  meetingItems: (count: number) => string;
  otherMeetingItems: (count: number) => string;
  emptyDefault: string;
  emptyFiltered: string;
  emptyAgenda: string;
  emptyAgendaFiltered: string;
  showClaims: string;
  showTopics: string;
  topicPrefix: string;
  editGoalAria: string;
  editAgendaAria: string;
  pendingGoalProposalsAria: string;
  pendingSummaryProposalsAria: string;
  autoPill: string;
  autoPillTitle: string;
  approvalNeeded: string;
  draft: string;
  stale: string;
  jump: string;
  citationLabel: (index: number, total: number) => string;
  prevCitation: string;
  nextCitation: string;
  diffAddedSr: string;
  diffRemovedSr: string;
  sourcesLabel: string;
  sourceDoc: string;
  sourceWeb: string;
  checkWikiTasks: string;
  webLookup: string;
  markAnswered: string;
  onTasksBoard: string;
  addToTasksBoard: string;
  adding: string;
  addAllTasks: (count: number) => string;
  addingBatch: (done: number, total: number) => string;
  breakStall: string;
  askAngle: string;
  retry: string;
  retrying: string;
  pausedSuffix: string;
  retrySync: string;
  extracting: string;
  reconciling: string;
  catchingUp: string;
  categories: {
    decisions: { label: string; bucket: string };
    tasks: { label: string; bucket: string };
    questions: { label: string; bucket: string };
    suggestions: { label: string; bucket: string };
    claims: { label: string; bucket: string };
    topics: { label: string; bucket: string };
  };
  quickAdd: {
    agenda: { label: string; placeholder: string };
    task: { label: string; placeholder: string };
    question: { label: string; placeholder: string };
    decision: { label: string; placeholder: string };
  };
  freshnessStages: {
    fast: string;
    reason: string;
    publish: string;
    wikiFailedReason: string;
  };
  snapshotModal: {
    subtitleFinal: string;
    subtitleLive: string;
    finalized: string;
    readOnly: string;
    goalNotSupplied: string;
    capturedItems: string;
    earlierItems: string;
    awaitingReconciliation: string;
    currentDiscussion: string;
    processingAndActivity: string;
    processingDetails: string;
    operatorDiagnostics: string;
    sourceHost: string;
    pipelineTitle: string;
    extractionLabel: string;
    extractionDesc: string;
    reasoningLabel: string;
    reasoningDesc: string;
    coverageLabel: (count: number) => string;
    wikiPublishLabel: string;
    wikiPublishText: string;
    close: string;
    done: string;
  };
}

export const LIVE_ASSIST_COPY: Record<LiveAssistLocale, LiveAssistCopy> = {
  en: {
    goal: "Goal",
    goalKicker: "Meeting goal",
    setGoal: "Set goal",
    noGoalTasksLine: (count) => `${count} ${count === 1 ? "task" : "tasks"} to review, no goal set`,
    noGoalEmpty: "No goal set",
    outcomeAgendasDone: (count) => `${count} ${count === 1 ? "agenda" : "agendas"} done`,
    outcomeOpenQuestions: (count) => `${count} open ${count === 1 ? "question" : "questions"}`,
    outcomeOpen: (count) => `${count} open`,
    outcomeTasks: (count) => `${count} ${count === 1 ? "task" : "tasks"}`,
    outcomeClaimsTopics: (claims, topics) =>
      [claims > 0 ? `${claims} ${claims === 1 ? "claim" : "claims"}` : "", topics > 0 ? `${topics} ${topics === 1 ? "topic" : "topics"}` : ""]
        .filter(Boolean)
        .join(" · "),
    agendaPreviewOpenQ: (count) => `${count} open ${count === 1 ? "question" : "questions"}`,
    agendaPreviewOpenT: (count) => `${count} open ${count === 1 ? "task" : "tasks"}`,
    agendaPreviewClaims: (count) => `${count} ${count === 1 ? "claim" : "claims"}`,
    agendaPreviewTopics: (count) => `${count} ${count === 1 ? "topic" : "topics"}`,
    readonlyTitle: "Live Assist notes",
    finalSnapshot: "Final snapshot",
    incompleteSnapshot: "Incomplete snapshot",
    add: "Add",
    cancel: "Cancel",
    save: "Save",
    export: "Export",
    exportAria: "Export Markdown",
    snapshot: "Snapshot",
    snapshotFull: "Meeting snapshot",
    meetingSummary: "Meeting summary",
    meetingSoFar: "Meeting so far",
    currentDiscussion: "Current discussion",
    summaryTab: "Summary",
    soFarTab: "So far",
    currentTopicTab: "Current topic",
    copy: "Copy",
    copied: "Copied",
    copySummaryAria: "Copy summary",
    copiedSummaryAria: "Summary copied",
    updatingFromSpeech: "Updating from new speech",
    currentFocus: "Current:",
    quickCheck: "Quick check:",
    searchPlaceholder: "Search agenda and notes",
    filterAll: "All",
    filterReview: "Needs review",
    filterOpen: "Open",
    filterItemsAria: "Filter meeting items",
    filterTypeAria: "Filter by item type",
    itemsLayoutAria: "Items layout",
    clearFilters: "Clear filters",
    showingItemsCount: (shown, total) => `Showing ${shown} of ${total}`,
    allTypes: "All types",
    grouped: "Grouped",
    timeline: "Timeline",
    agenda: "Agenda",
    meetingItems: (count) => `Meeting items (${count})`,
    otherMeetingItems: (count) => `Other meeting items (${count})`,
    emptyDefault: "Agenda items will appear here as the meeting progresses.",
    emptyFiltered: "No meeting items match these filters.",
    emptyAgenda: "No discussion items yet.",
    emptyAgendaFiltered: "No discussion items match these filters.",
    showClaims: "Show claims",
    showTopics: "Show topics",
    topicPrefix: "Topic",
    editGoalAria: "Edit meeting goal",
    editAgendaAria: "Edit agenda",
    pendingGoalProposalsAria: "Pending meeting goal proposals",
    pendingSummaryProposalsAria: "Pending summary proposals",
    autoPill: "Auto",
    autoPillTitle: "Auto-detected from meeting discussion",
    approvalNeeded: "Approval needed",
    draft: "Draft",
    stale: "Stale",
    jump: "Jump",
    citationLabel: (index, total) => (total > 1 ? `Citation ${index} of ${total}` : `Citation ${index}`),
    prevCitation: "Previous citation",
    nextCitation: "Next citation",
    diffAddedSr: "added: ",
    diffRemovedSr: "removed: ",
    sourcesLabel: "Sources",
    sourceDoc: "Doc",
    sourceWeb: "Web",
    checkWikiTasks: "Check Wiki & Tasks",
    webLookup: "Web Lookup",
    markAnswered: "Mark answered",
    onTasksBoard: "On Tasks Board",
    addToTasksBoard: "Add to Tasks Board",
    adding: "Adding…",
    addAllTasks: (count) => `Add all tasks (${count})`,
    addingBatch: (done, total) => `Adding ${done}/${total}…`,
    breakStall: "Break stall",
    askAngle: "Ask angle",
    retry: "Retry",
    retrying: "Retrying…",
    pausedSuffix: "paused:",
    retrySync: "Retry sync",
    extracting: "Extracting…",
    reconciling: "Reconciling…",
    catchingUp: "Catching up…",
    categories: {
      decisions: { label: "Decisions", bucket: "Decisions & conclusions" },
      tasks: { label: "Tasks", bucket: "Tasks & commitments" },
      questions: { label: "Questions", bucket: "Questions" },
      suggestions: { label: "Suggestions", bucket: "Suggestions" },
      claims: { label: "Claims", bucket: "Claims & context" },
      topics: { label: "Topics", bucket: "Topics" },
    },
    quickAdd: {
      agenda: { label: "Agenda", placeholder: "Add an agenda item" },
      task: { label: "Task", placeholder: "Add an action item" },
      question: { label: "Question", placeholder: "Add an open question" },
      decision: { label: "Decision", placeholder: "Record a decision" },
    },
    freshnessStages: {
      fast: "Extraction",
      reason: "Reconciliation",
      publish: "Wiki publish",
      wikiFailedReason: "Could not save final snapshot to workspace Wiki",
    },
    snapshotModal: {
      subtitleFinal: "Final meeting snapshot",
      subtitleLive: "Live Assist",
      finalized: "Finalized",
      readOnly: "Read only",
      goalNotSupplied: "Not supplied",
      capturedItems: "Captured items",
      earlierItems: "Earlier items",
      awaitingReconciliation: "Awaiting reconciliation",
      currentDiscussion: "Current discussion",
      processingAndActivity: "Processing and activity",
      processingDetails: "Processing details",
      operatorDiagnostics: "Operator diagnostics",
      sourceHost: "Host",
      pipelineTitle: "Processing steps",
      extractionLabel: "Extraction",
      extractionDesc: "Extracts agenda items, decisions, actions, and questions from finalized speech.",
      reasoningLabel: "Reasoning",
      reasoningDesc: "Reconciles extracted items and updates summaries and relationships.",
      coverageLabel: (count) => `coverage ${count}`,
      wikiPublishLabel: "Wiki publish",
      wikiPublishText: "Publishes the finalized meeting snapshot into the workspace Wiki.",
      close: "Close",
      done: "Done",
    },
  },
  vi: {
    goal: "Mục tiêu",
    goalKicker: "Mục tiêu cuộc họp",
    setGoal: "Đặt mục tiêu",
    noGoalTasksLine: (count) => `${count} việc cần xem · chưa đặt mục tiêu`,
    noGoalEmpty: "Chưa đặt mục tiêu",
    outcomeAgendasDone: (count) => `${count} agenda hoàn thành`,
    outcomeOpenQuestions: (count) => `${count} câu hỏi mở`,
    outcomeOpen: (count) => `${count} đang mở`,
    outcomeTasks: (count) => `${count} việc cần làm`,
    outcomeClaimsTopics: (claims, topics) =>
      [claims > 0 ? `${claims} nhận định` : "", topics > 0 ? `${topics} chủ đề` : ""].filter(Boolean).join(" · "),
    agendaPreviewOpenQ: (count) => `${count} câu hỏi mở`,
    agendaPreviewOpenT: (count) => `${count} việc cần làm`,
    agendaPreviewClaims: (count) => `${count} nhận định`,
    agendaPreviewTopics: (count) => `${count} chủ đề`,
    readonlyTitle: "Ghi chú Live Assist",
    finalSnapshot: "Bản chụp cuối",
    incompleteSnapshot: "Bản chụp chưa hoàn tất",
    add: "Thêm",
    cancel: "Hủy",
    save: "Lưu",
    export: "Xuất",
    exportAria: "Export Markdown",
    snapshot: "Bản chụp",
    snapshotFull: "Bản chụp cuộc họp",
    meetingSummary: "Tóm tắt cuộc họp",
    meetingSoFar: "Tóm tắt đến hiện tại",
    currentDiscussion: "Đang thảo luận",
    summaryTab: "Tóm tắt",
    soFarTab: "Đến nay",
    currentTopicTab: "Chủ đề hiện tại",
    copy: "Sao chép",
    copied: "Đã chép",
    copySummaryAria: "Sao chép tóm tắt",
    copiedSummaryAria: "Đã sao chép tóm tắt",
    updatingFromSpeech: "Đang cập nhật từ lời nói mới",
    currentFocus: "Hiện tại:",
    quickCheck: "Cần làm rõ:",
    searchPlaceholder: "Tìm agenda và ghi chú",
    filterAll: "Tất cả",
    filterReview: "Cần xem lại",
    filterOpen: "Đang mở",
    filterItemsAria: "Lọc mục cuộc họp",
    filterTypeAria: "Lọc theo loại mục",
    itemsLayoutAria: "Bố cục danh sách",
    clearFilters: "Xóa bộ lọc",
    showingItemsCount: (shown, total) => `Đang hiện ${shown}/${total}`,
    allTypes: "Tất cả loại",
    grouped: "Theo nhóm",
    timeline: "Dòng thời gian",
    agenda: "Agenda",
    meetingItems: (count) => `Mục cuộc họp (${count})`,
    otherMeetingItems: (count) => `Mục khác (${count})`,
    emptyDefault: "Các mục agenda sẽ xuất hiện khi cuộc họp diễn ra.",
    emptyFiltered: "Không có mục nào khớp bộ lọc.",
    emptyAgenda: "Chưa có mục thảo luận.",
    emptyAgendaFiltered: "Không có mục thảo luận khớp bộ lọc.",
    showClaims: "Hiện nhận định",
    showTopics: "Hiện chủ đề",
    topicPrefix: "Chủ đề",
    editGoalAria: "Sửa mục tiêu cuộc họp",
    editAgendaAria: "Sửa agenda",
    pendingGoalProposalsAria: "Đề xuất sửa mục tiêu đang chờ",
    pendingSummaryProposalsAria: "Đề xuất sửa tóm tắt đang chờ",
    autoPill: "Tự động",
    autoPillTitle: "Tự động phát hiện từ nội dung cuộc họp",
    approvalNeeded: "Cần duyệt",
    draft: "Nháp",
    stale: "Cũ",
    jump: "Nhảy tới",
    citationLabel: (index, total) => (total > 1 ? `Trích dẫn ${index}/${total}` : `Trích dẫn ${index}`),
    prevCitation: "Trích dẫn trước",
    nextCitation: "Trích dẫn tiếp theo",
    diffAddedSr: "thêm: ",
    diffRemovedSr: "bỏ: ",
    sourcesLabel: "Nguồn",
    sourceDoc: "Tài liệu",
    sourceWeb: "Web",
    checkWikiTasks: "Kiểm tra Wiki & Tasks",
    webLookup: "Tra cứu web",
    markAnswered: "Đánh dấu đã trả lời",
    onTasksBoard: "Trên Tasks Board",
    addToTasksBoard: "Thêm vào Tasks Board",
    adding: "Đang thêm…",
    addAllTasks: (count) => `Thêm tất cả (${count})`,
    addingBatch: (done, total) => `Đang thêm ${done}/${total}…`,
    breakStall: "Gỡ bế tắc",
    askAngle: "Hỏi góc khác",
    retry: "Thử lại",
    retrying: "Đang thử lại…",
    pausedSuffix: "tạm dừng:",
    retrySync: "Thử đồng bộ lại",
    extracting: "Đang trích xuất…",
    reconciling: "Đang tổng hợp…",
    catchingUp: "Đang theo kịp…",
    categories: {
      decisions: { label: "Quyết định", bucket: "Quyết định & kết luận" },
      tasks: { label: "Việc cần làm", bucket: "Việc cần làm & cam kết" },
      questions: { label: "Câu hỏi", bucket: "Câu hỏi" },
      suggestions: { label: "Gợi ý", bucket: "Gợi ý" },
      claims: { label: "Nhận định", bucket: "Nhận định & bối cảnh" },
      topics: { label: "Chủ đề", bucket: "Chủ đề" },
    },
    quickAdd: {
      agenda: { label: "Agenda", placeholder: "Thêm mục agenda" },
      task: { label: "Việc cần làm", placeholder: "Thêm việc cần làm" },
      question: { label: "Câu hỏi", placeholder: "Thêm câu hỏi mở" },
      decision: { label: "Quyết định", placeholder: "Ghi nhận quyết định" },
    },
    freshnessStages: {
      fast: "Trích xuất",
      reason: "Tổng hợp",
      publish: "Lưu Wiki",
      wikiFailedReason: "Không thể lưu bản chụp cuối vào Wiki của workspace",
    },
    snapshotModal: {
      subtitleFinal: "Bản chụp cuối cuộc họp",
      subtitleLive: "Live Assist",
      finalized: "Đã hoàn tất",
      readOnly: "Chỉ đọc",
      goalNotSupplied: "Chưa cung cấp",
      capturedItems: "Mục đã ghi nhận",
      earlierItems: "Mục trước đó",
      awaitingReconciliation: "Đang chờ tổng hợp",
      currentDiscussion: "Thảo luận hiện tại",
      processingAndActivity: "Xử lý & hoạt động",
      processingDetails: "Chi tiết xử lý",
      operatorDiagnostics: "Chẩn đoán vận hành",
      sourceHost: "Chủ cuộc họp",
      pipelineTitle: "Các bước xử lý",
      extractionLabel: "Trích xuất",
      extractionDesc: "Trích xuất agenda, quyết định, việc cần làm và câu hỏi từ lời nói đã chốt.",
      reasoningLabel: "Tổng hợp",
      reasoningDesc: "Đối chiếu các mục đã trích xuất, cập nhật tóm tắt và mối liên hệ.",
      coverageLabel: (count) => `đã phủ ${count}`,
      wikiPublishLabel: "Lưu Wiki",
      wikiPublishText: "Xuất bản chụp cuối cuộc họp vào Wiki của workspace.",
      close: "Đóng",
      done: "Xong",
    },
  },
};

const TYPE_LABELS_VI: Record<string, string> = {
  decision: "Quyết định",
  conclusion: "Kết luận",
  agreement: "Đồng thuận",
  task: "Việc cần làm",
  commitment: "Cam kết",
  question: "Câu hỏi",
  suggestion: "Gợi ý",
  claim: "Nhận định",
  topic: "Chủ đề",
  agenda: "Agenda",
  correction: "Đính chính",
  answer: "Trả lời",
};

const STATUS_LABELS_VI: Record<string, string> = {
  pending: "Chờ xử lý",
  open: "Đang mở",
  proposed: "Đề xuất",
  accepted: "Đã nhận",
  in_progress: "Đang làm",
  blocked: "Bị chặn",
  completed: "Đã hoàn thành",
  cancelled: "Đã hủy",
  answered: "Đã trả lời",
  deferred: "Tạm hoãn",
  withdrawn: "Đã rút lại",
  tentative: "Tạm thời",
  agreed: "Đã thống nhất",
  contested: "Đang tranh luận",
  unresolved: "Chưa chốt",
  uncertain: "Chưa chắc chắn",
  superseded: "Đã thay thế",
};

const DETAIL_LABELS_EN: Record<string, string> = {
  assignees_text: "Assignee",
  assignee: "Assignee",
  owner: "Owner",
  deadline_text: "Due",
  deadline_date: "Due date",
  due: "Due",
  definition_of_done: "Done criteria",
  deliverables: "Deliverables",
  timezone: "Timezone",
  tags: "Tags",
  claim_type: "Type",
};

const DETAIL_LABELS_VI: Record<string, string> = {
  assignees_text: "Phụ trách",
  assignee: "Phụ trách",
  owner: "Phụ trách",
  deadline_text: "Hạn chót",
  deadline_date: "Ngày hạn",
  due: "Hạn chót",
  definition_of_done: "Tiêu chí xong",
  deliverables: "Sản phẩm bàn giao",
  timezone: "Múi giờ",
  tags: "Thẻ",
  claim_type: "Loại",
};

function titleCase(raw: string): string {
  const spaced = raw.replaceAll("_", " ").trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : "";
}

export function liveAssistTypeLabel(type: string, locale: LiveAssistLocale): string {
  if (locale === "vi") return TYPE_LABELS_VI[type.toLowerCase()] || titleCase(type);
  return titleCase(type);
}

export function liveAssistStatusLabel(status: string, locale: LiveAssistLocale): string {
  if (locale === "vi") return STATUS_LABELS_VI[status.toLowerCase()] || titleCase(status);
  return titleCase(status);
}

export function liveAssistDetailLabel(key: string, locale: LiveAssistLocale): string {
  const table = locale === "vi" ? DETAIL_LABELS_VI : DETAIL_LABELS_EN;
  return table[key.toLowerCase()] || titleCase(key);
}

const PIPELINE_STATUS_VI: Record<string, string> = {
  completed: "hoàn tất",
  complete: "hoàn tất",
  published: "đã lưu",
  running: "đang chạy",
  publishing: "đang lưu",
  waiting_for_previous: "chờ lượt trước",
  pending: "đang chờ",
  idle: "rảnh",
  failed: "lỗi",
};

export function liveAssistPipelineStatusLabel(status: string, locale: LiveAssistLocale): string {
  const normalized = status.toLowerCase();
  if (locale === "vi") return PIPELINE_STATUS_VI[normalized] || status.replaceAll("_", " ");
  return status.replaceAll("_", " ");
}

const FRESHNESS_ERROR_LABELS_EN: Record<string, string> = {
  model_not_configured: "AI model is not configured for Live Assist",
  model_auth_error: "AI authentication failed — check API key in Settings",
  model_config_error: "AI configuration error — check model settings",
  model_unavailable: "AI model temporarily unavailable",
  invalid_json: "AI returned malformed output",
  schema_invalid: "AI output failed schema validation",
  invalid_citation_or_item: "AI output could not be grounded to transcript",
  incomplete_reconciliation: "Reconciliation pass was incomplete",
  invalid_details: "AI returned invalid item details",
  context_only_extraction: "Extraction cited out-of-window context",
};

const FRESHNESS_ERROR_LABELS_VI: Record<string, string> = {
  model_not_configured: "Chưa cấu hình model AI cho Live Assist",
  model_auth_error: "Lỗi xác thực AI — kiểm tra API key trong Settings",
  model_config_error: "Lỗi cấu hình AI — kiểm tra thiết lập model",
  model_unavailable: "Model AI tạm thời không khả dụng",
  invalid_json: "AI trả về dữ liệu sai định dạng",
  schema_invalid: "Dữ liệu AI không hợp lệ theo schema",
  invalid_citation_or_item: "Không thể đối chiếu trích dẫn với transcript",
  incomplete_reconciliation: "Lượt tổng hợp chưa hoàn tất",
  invalid_details: "Chi tiết mục AI trả về không hợp lệ",
  context_only_extraction: "Trích xuất dẫn nguồn ngoài khung ngữ cảnh",
};

export function describeFreshnessError(code: string | undefined, locale: LiveAssistLocale = "en"): string {
  if (!code) return locale === "vi" ? "Xử lý thất bại" : "Processing failed";
  const table = locale === "vi" ? FRESHNESS_ERROR_LABELS_VI : FRESHNESS_ERROR_LABELS_EN;
  return table[code] || titleCase(code);
}
