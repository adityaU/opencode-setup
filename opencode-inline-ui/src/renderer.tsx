import { For, Show, type JSX } from "solid-js"
import {
  AlertBlock,
  BadgeBlock,
  BlockquoteBlock,
  CalloutBlock,
  CardBlock,
  DividerBlock,
  KvBlock,
  MarkdownBlock,
  ProgressBlock,
  SeparatorBlock,
  StatusBlock,
  TableBlock,
} from "./blocksCore.js"
import {
  AvatarBlock,
  CodeWidgetBlock,
  DiffBlock,
  FileTreeBlock,
  ListBlock,
  MermaidBlock,
  MetricBlock,
  StatGroupBlock,
  StepsBlock,
  TerminalBlock,
  TimelineBlock,
} from "./blocksData.js"
import {
  AccordionBlock,
  AudioBlock,
  ButtonBlock,
  FlexBlock,
  FormBlock,
  GridBlock,
  ImageBlock,
  LinkBlock,
  PdfBlock,
  TabsBlock,
  TagGroupBlock,
  ToggleBlock,
  VideoBlock,
} from "./blocksInteractive.js"
import { ChartBlock } from "./charts.js"
import { GaugeBlock, SparklineBlock, HeatmapBlock, SankeyBlock, GanttBlock } from "./chartsExtra.js"
import { LiveBlock } from "./liveBlock.js"
import { InlineMd } from "./markdown.js"
import type { RenderContext, UIBlock, UIPayload } from "./types.js"
import { ChecklistBlock, DateTimeBlock, RatingBlock, SliderBlock, WizardBlock } from "./widgetsInputs.js"
import { CommandBlock, ComparisonBlock, CountdownBlock, JsonBlock, KanbanBlock, LogBlock } from "./widgetsStructured.js"

const MAX_DEPTH = 12

function BlockList(props: {
  readonly blocks: readonly UIBlock[]
  readonly rc: RenderContext
  readonly depth: number
  readonly allowLive?: boolean
}): JSX.Element {
  if (props.depth > MAX_DEPTH || !props.blocks.length) return <></>

  const renderChildren = (kids: readonly UIBlock[], allowLive = props.allowLive): JSX.Element => (
    <BlockList blocks={kids} rc={props.rc} depth={props.depth + 1} allowLive={allowLive} />
  )

  return (
    <div class="ocui-blocks">
      <For each={props.blocks}>
        {(block) => <SingleBlock block={block} rc={props.rc} renderChildren={renderChildren} allowLive={props.allowLive} />}
      </For>
    </div>
  )
}

function SingleBlock(props: {
  readonly block: UIBlock
  readonly rc: RenderContext
  readonly renderChildren: (kids: readonly UIBlock[], allowLive?: boolean) => JSX.Element
  readonly allowLive?: boolean
}): JSX.Element {
  const { type, data } = props.block
  // Any widget can read its data from a live API instead of carrying it inline.
  if (props.allowLive !== false && typeof data.source === "object" && data.source !== null && "connection" in data.source) {
    return (
      <LiveBlock
        block={props.block}
        renderBlock={(bound) => (
          <SingleBlock block={bound} rc={props.rc} allowLive={false} renderChildren={(kids) => props.renderChildren(kids, false)} />
        )}
      />
    )
  }
  switch (type) {
    case "card":
      return <CardBlock data={data} rc={props.rc} renderChildren={props.renderChildren} />
    case "table":
      return <TableBlock data={data} rc={props.rc} />
    case "kv":
      return <KvBlock data={data} rc={props.rc} />
    case "status":
      return <StatusBlock data={data} rc={props.rc} />
    case "alert":
      return <AlertBlock data={data} rc={props.rc} />
    case "callout":
      return <CalloutBlock data={data} rc={props.rc} renderChildren={props.renderChildren} />
    case "progress":
      return <ProgressBlock data={data} rc={props.rc} />
    case "badge":
      return <BadgeBlock data={data} rc={props.rc} />
    case "markdown":
      return <MarkdownBlock data={data} rc={props.rc} />
    case "blockquote":
      return <BlockquoteBlock data={data} rc={props.rc} />
    case "divider":
      return <DividerBlock data={data} rc={props.rc} />
    case "separator":
      return <SeparatorBlock data={data} rc={props.rc} />
    case "metric":
      return <MetricBlock data={data} rc={props.rc} />
    case "stat-group":
    case "stat_group":
      return <StatGroupBlock data={data} rc={props.rc} />
    case "steps":
      return <StepsBlock data={data} rc={props.rc} />
    case "list":
      return <ListBlock data={data} rc={props.rc} />
    case "timeline":
      return <TimelineBlock data={data} rc={props.rc} />
    case "diff":
      return <DiffBlock data={data} rc={props.rc} />
    case "terminal":
      return <TerminalBlock data={data} />
    case "file-tree":
    case "file_tree":
      return <FileTreeBlock data={data} rc={props.rc} />
    case "avatar":
      return <AvatarBlock data={data} />
    case "code":
      return <CodeWidgetBlock data={data} rc={props.rc} />
    case "mermaid":
      return <MermaidBlock data={data} rc={props.rc} />
    case "chart":
      return <ChartBlock data={data} rc={props.rc} />
    case "gauge":
      return <GaugeBlock data={data} rc={props.rc} />
    case "sparkline":
      return <SparklineBlock data={data} rc={props.rc} />
    case "heatmap":
      return <HeatmapBlock data={data} rc={props.rc} />
    case "sankey":
      return <SankeyBlock data={data} rc={props.rc} />
    case "gantt":
      return <GanttBlock data={data} rc={props.rc} />
    case "json":
      return <JsonBlock data={data} rc={props.rc} />
    case "log":
      return <LogBlock data={data} rc={props.rc} />
    case "comparison":
      return <ComparisonBlock data={data} rc={props.rc} />
    case "kanban":
      return <KanbanBlock data={data} rc={props.rc} />
    case "countdown":
      return <CountdownBlock data={data} rc={props.rc} />
    case "command":
      return <CommandBlock data={data} rc={props.rc} />
    case "slider":
      return <SliderBlock data={data} rc={props.rc} />
    case "checklist":
      return <ChecklistBlock data={data} rc={props.rc} />
    case "rating":
      return <RatingBlock data={data} rc={props.rc} />
    case "datetime":
      return <DateTimeBlock data={data} rc={props.rc} />
    case "wizard":
      return <WizardBlock data={data} rc={props.rc} />
    case "grid":
      return <GridBlock data={data} renderChildren={props.renderChildren} />
    case "flex":
      return <FlexBlock data={data} renderChildren={props.renderChildren} />
    case "tabs":
      return <TabsBlock data={data} rc={props.rc} renderChildren={props.renderChildren} />
    case "accordion":
      return <AccordionBlock data={data} rc={props.rc} renderChildren={props.renderChildren} />
    case "button":
      return <ButtonBlock data={data} rc={props.rc} />
    case "form":
      return <FormBlock data={data} rc={props.rc} />
    case "toggle":
      return <ToggleBlock data={data} rc={props.rc} />
    case "tag-group":
    case "tag_group":
      return <TagGroupBlock data={data} rc={props.rc} />
    case "link":
      return <LinkBlock data={data} rc={props.rc} />
    case "image":
      return <ImageBlock data={data} rc={props.rc} />
    case "pdf":
      return <PdfBlock data={data} rc={props.rc} />
    case "video":
      return <VideoBlock data={data} rc={props.rc} />
    case "audio":
      return <AudioBlock data={data} rc={props.rc} />
    default:
      return <div class="ocui-unknown">{`Unknown UI block type: ${type}`}</div>
  }
}

const SELF_FRAMED_TYPES = new Set([
  "alert",
  "callout",
  "status",
  "card",
  "tabs",
  "accordion",
  "table",
  "kv",
  "steps",
  "terminal",
  "diff",
  "code",
  "mermaid",
  "chart",
  "gauge",
  "sparkline",
  "heatmap",
  "sankey",
  "gantt",
  "json",
  "log",
  "comparison",
  "kanban",
  "countdown",
  "command",
  "slider",
  "checklist",
  "rating",
  "datetime",
  "wizard",
  "file-tree",
  "file_tree",
  "form",
  "blockquote",
  "link",
  "toggle",
  "metric",
  "stat-group",
  "stat_group",
  "divider",
  "separator",
  "image",
  "video",
  "pdf",
  "audio",
  "badge",
  "tag-group",
  "tag_group",
  "button",
  "avatar",
  "grid",
  "flex",
])

export function isSelfFramedType(type: string): boolean {
  return SELF_FRAMED_TYPES.has(type)
}

/** One top-level widget, rendered exactly as `InlineUIRenderer` renders it inside its block list. */
export function UIBlockView(props: { readonly block: UIBlock; readonly rc: RenderContext }): JSX.Element {
  const renderChildren = (kids: readonly UIBlock[], allowLive?: boolean): JSX.Element => (
    <BlockList blocks={kids} rc={props.rc} depth={1} allowLive={allowLive} />
  )
  return <SingleBlock block={props.block} rc={props.rc} renderChildren={renderChildren} />
}

function isFramelessPayload(payload: UIPayload): boolean {
  if (payload.title && payload.title.trim().length > 0) return false
  if (payload.blocks.length === 0) return false
  return payload.blocks.every((b) => SELF_FRAMED_TYPES.has(b.type))
}

export function InlineUIRenderer(props: {
  readonly payload: UIPayload
  readonly rc: RenderContext
}): JSX.Element {
  const frameless = () => isFramelessPayload(props.payload)

  return (
    <div class="ocui-root" data-frameless={frameless() ? "true" : undefined}>
      <Show when={props.payload.title}>
        {(title) => (
          <div class="ocui-header">
            <span class="ocui-header-icon" aria-hidden="true">
              <props.rc.ctx.ui.Icon name="cube" size="small" />
            </span>
            <span>
              <InlineMd text={title()} rc={props.rc} />
            </span>
          </div>
        )}
      </Show>
      <BlockList blocks={props.payload.blocks} rc={props.rc} depth={0} />
    </div>
  )
}
