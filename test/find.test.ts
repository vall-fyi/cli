// What somebody says in everyday words, and the tool that does it, over every tool the apps listed on 27 December 2026
// (tools.json.gz: names, descriptions and arguments only; the drawing app's as of January 2027). AGENTS-2657.
import { expect, test } from "bun:test";
import { rank, stem } from "../src/mcp/find";

const T = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(`${import.meta.dir}/tools.json.gz`).bytes()))) as Record<string, { name: string; description?: string }[]>;
const all = Object.entries(T).flatMap(([app, ts]) => ts.map((tool) => ({ app, tool })));
/** app (* = every app) | what is asked | one of these is among the first three ("name:operation" for a grouped tool). */
const misses = (list: string) => list.trim().split("\n").flatMap((l) => {
  const [app, q, want] = l.split("|").map((s) => s.trim()) as [string, string, string];
  const top = rank(q, app === "*" ? all : all.filter((x) => x.app === app)).slice(0, 3).map((h) => `${app === "*" ? `${h.app}_` : ""}${h.tool.name}${h.action ? `:${h.action}` : ""}`);
  return want.split(",").some((w) => top.includes(w)) ? [] : [`${app}: ${q} → ${top.join(", ")}`];
});

test("the drawing app with screens, components and imports: today's words, and the old ones for the same things", () => {
  expect(misses(`
  vector | design a screen | draw_document
  vector | import from figma | import_figma_file,look_at_figma_file
  vector | make a component | create_component
  vector | create a symbol | create_component
  vector | list symbols | list_library
  vector | delete symbol | delete_component
  vector | get css | get_document_inspect
  vector | hand off to a developer | get_document_inspect
  vector | show me the picture | get_document_picture
  vector | share a prototype | create_document_share,update_share
  * | design an app screen | vector_draw_document
  * | draw a wireframe | vector_draw_document
  * | import from figma | vector_import_figma_file,frame_figma
  `)).toEqual([]);
});

test("the 20 real queries of the audit", () => {
  expect(misses(`
  tasks | create task | create_task
  tasks | add a task | create_task
  tasks | move task | move_task
  tasks | undo | restore_tasks
  ai | save reply | save_reply
  ai | save to write | save_reply
  forms | create a survey | create_form
  forms | create form | create_form
  files | upload file | upload_file
  files | move file | update_file
  book | out of office | set_availability
  mail | send email | create_conversation
  sheets | update cell | write_range
  sheets | write range | write_range
  slides | new presentation | create_deck
  slides | create deck | create_deck
  wiki | restore page | restore_pages
  vector | outline stroke | draw_document
  video | list projects | project_read:list
  frame | list projects | project_read:list`)).toEqual([]);
});
test("other everyday words, in one app and over all of them", () => {
  expect(misses(`
  * | send an email | mail_create_conversation,mail_reply_conversation
  * | move a file to another folder | files_update_file,files_change_files
  * | make a new spreadsheet | sheets_create_workbook
  * | change a cell in a spreadsheet | sheets_write_range
  * | create an invoice | invoice_create_invoice
  * | record a payment | invoice_create_invoice_payment
  * | shorten a url | links_create_link
  * | publish my form | forms_open_form
  * | add a contact | contacts_create_contact
  * | find a customer by email | contacts_search_contacts,contacts_list_contacts
  * | write a blog post | write_create_document
  * | schedule a social media post | social_create_post,social_create_many_posts
  * | take a screenshot of a website | shots_screenshot,shots_capture_page
  * | reply to a support ticket | desk_reply
  * | turn off a feature flag | flags_set_flag
  * | set an environment variable | env_set_var
  * | cancel a meeting | book_cancel_booking
  * | post a message in a channel | chat_post_message
  * | see who is on call | monitor_get_oncall
  * | make a presentation | slides_create_deck
  * | delete a file | files_delete_file
  * | share a file | files_create_share,files_send_file
  * | undo delete workbook | sheets_restore_workbook
  * | rename a page | wiki_edit_page,docs_edit_page,pages_update_page
  * | create a questionnaire | forms_create_form
  * | report an incident | status_open_incident
  * | run a cron job now | cron_run_job
  * | translate subtitles | captions_translate_transcript
  * | send a newsletter | news_send_campaign
  * | vacation | book_set_availability
  sheets | sort by a column | sort_range
  sheets | make a chart | create_chart
  sheets | put data in cells | write_range
  tasks | mark as done | move_task,complete_todo
  tasks | give the task to somebody | assign_task
  tasks | remove a label | delete_label
  files | expiry of a file | update_file
  files | ask somebody for files | create_upload_request
  mail | unsubscribe sender | block_sender
  mail | answer an email | reply_conversation
  mail | archive email | close_conversation
  book | move a meeting | reschedule_booking
  book | get rid of a booking page | delete_page
  slides | save as pdf | export_deck
  slides | import pptx | import_powerpoint
  wiki | new page | create_page
  vector | make an svg logo | generate_document,create_document
  * | create a landing page | pages_create_page,pages_create_site
  * | generate an image from text | image_create_design,image_generate_picture,ai_send_message
  * | add a teammate to a project | video_project:add_member,frame_project:members
  * | log expenses | fin_create_expense_from_receipt,fin_create_expense,invoice_create_expense
  * | back up a database | backups_create_source,backups_run_source,backups_run_backup
  * | receive webhooks | hooks_create_endpoint
  * | check if my website is down | monitor_create_check,monitor_list_checks
  * | create a changelog entry | release_create_release,docs_add_changelog_entry
  * | send an email to a customer | mail_create_conversation
  * | email my colleague | mail_create_conversation
  * | write to a client | mail_create_conversation
  * | send an invoice to a client | invoice_send_invoice
  * | find a customer by email | contacts_list_contacts
  * | is my website down | monitor_create_check
  * | the site went down | monitor_create_check
  * | make a qr code | links_get_link_qr
  * | transcribe an audio file | audio_transcribe_clip,audio_create_project,captions_create_project
  * | send a reminder to a client who hasn't paid | invoice_remind_invoice,invoice_send_or_remind_invoices
  * | review a pull request | review_create_review
  * | find messages about pricing | chat_search_messages
  tasks | delete a task | delete_task
  tasks | assign to me | assign_task
  tasks | start a sprint | create_cycle
  desk | close the ticket | change_ticket,update_ticket,set_ticket_status,close_ticket
  docs | publish the docs | publish_change
  chat | make a channel | create_channel
  links | link stats | get_link_analytics
  invoice | mark as paid | create_invoice_payment
  flags | roll out to 10 percent | set_flag
  wiki | move page | move_page,move_pages,edit_page
  write | export as word | export_document
  forms | close the form | close_form
  social | post now | create_post
  cron | every day at 9 | create_job`)).toEqual([]);
});
test("everyday words that led to another app (AGENTS-3751)", () => {
  expect(misses(`
  * | add a button to my link page | bio_create_page_block
  * | put a button on my link in bio | bio_create_page_block
  * | remove background | thumbs_cut_out_picture
  * | remove the background of a photo | thumbs_cut_out_picture
  * | voice over | audio_generate_speech
  * | make a voice-over | audio_generate_speech
  * | website visitors this week | stats_get_metric,stats_query_metric
  * | how many people visited my site | stats_query_metric
  * | traffic by country | stats_get_breakdown
  * | backup my database | backups_create_source
  * | back up our server | backups_create_source
  * | put testimonials on my site | reviews_get_widget
  * | show reviews on my website | reviews_get_widget
  * | clean a logo | vector_vectorize_document
  * | trace a logo to svg | vector_vectorize_document
  * | add a logo to my invoice | invoice_add_logo
  * | run a backup this week | backups_run_backup
  * | restore my backup | backups_restore_snapshot,backups_list_restores,backups_restore_source
  * | what is due today | tasks_list_tasks,tasks_list_my_tasks
  * | who visited my docs | docs_get_site_analytics
  desk | who is on my website | list_online_visitors
  * | make a deal | contacts_create_deal
  * | watch a website | monitor_create_check
  * | connect a form to tasks | flows_create_flow,flows_write_flow
  * | put a form on the page | pages_add_section`)).toEqual([]);
  // the grouped tools of Video and Frame don't take the places, also where no app has it in a tool's name
  const top = rank("remove background", all.filter((x) => x.app !== "image")); expect(top[0]!.tool.name).toBe("cut_out_picture");
  const n = new Map<object, number>(); for (const h of rank("add to a project", all)) n.set(h.tool, (n.get(h.tool) ?? 0) + 1); expect(Math.max(...n.values())).toBeLessThanOrEqual(2);
});
test("a tool that deletes, disconnects or takes away comes first only when it was asked for", () => {
  const first = (app: string, q: string) => rank(q, all.filter((x) => x.app === app))[0]!.tool.name;
  const top = (app: string, q: string) => rank(q, all.filter((x) => x.app === app)).slice(0, 3).map((h) => h.tool.name).join(" ");
  expect([first("files", "delete file"), first("mail", "disconnect send as"), first("files", "take a file"), first("tasks", "get rid of a label")]).toEqual(["delete_file", "disconnect_mailbox_send_as", "take_file", "delete_label"]);
  expect(`${top("mail", "send email")} ${top("files", "move file")} ${top("files", "file")} ${top("mail", "mailbox")}`).not.toMatch(/delete|disconnect|take_/);
});
test("a list in a grouped tool is an answer of its own; words nobody knows give the nearest, or nothing", () => {
  const h = rank("list projects", all.filter((x) => x.app === "video")).find((x) => x.tool.name === "project_read")!;
  expect([h.action, h.about]).toEqual(["list", "List the org's video projects, newest first. Keyset pages: pass nextCursor back as cursor."]);
  expect(rank("zzyzx qwrty", all)).toEqual([]); expect(rank("  ", all)).toEqual([]); expect(rank("the", all)).toEqual([]);
  expect(rank("please create a task about zzyzx for the qwrty launch", all.filter((x) => x.app === "tasks"))[0]!.tool.name).toBe("create_task");
});
test("endings", () => {
  for (const [a, b] of [["files", "file"], ["restoring", "restore"], ["restored", "restore"], ["entries", "entry"], ["replies", "reply"], ["planning", "plan"]]) expect([a, stem(a!)]).toEqual([a!, stem(b!)]);
  expect(stem("status")).not.toBe(stem("stat")); expect(stem("access")).toBe("access");
});
test("quick enough to ask often", () => {
  rank("warm up", all); const t = performance.now(); for (let i = 0; i < 10; i++) rank("send a reminder to a customer", all);
  expect((performance.now() - t) / 10).toBeLessThan(150);
});

test("a question is answered by a tool that reads; asking for a change still finds the one that changes", () => {
  const first = (app: string, q: string) => { const h = rank(q, all.filter((x) => x.app === app))[0]!; return h.tool.name + (h.action ? `:${h.action}` : ""); };
  for (const [app, q, want] of [["wiki", "show deleted pages", "list_trash"], ["frame", "list projects", "project_read:list"], ["video", "list projects", "project_read:list"],
    ["wiki", "trash a page", "trash_page"], ["write", "publish my document", "publish_document"], ["social", "change a scheduled post", "update_post"]])
    expect(`${app}: ${q} → ${first(app!, q!)}`).toBe(`${app}: ${q} → ${want}`);
  for (const [app, q] of [["write", "search my documents"], ["ai", "find a conversation"], ["social", "what is scheduled"], ["mail", "show scheduled emails"], ["docs", "preview a page"]])
    expect(`${app}: ${q} → ${first(app!, q!)}`).toMatch(/→ (list|get|read|search|find|preview)_/);
});
test("a cell is a range of one (AGENTS-3148)", () => {
  const sheets = all.filter((x) => x.app === "sheets"); for (const q of ["update cell", "update cells"]) expect([q, rank(q, sheets)[0]!.tool.name]).toEqual([q, "write_range"]);
});
