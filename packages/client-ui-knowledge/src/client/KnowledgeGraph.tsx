/**
 * KnowledgeGraph.tsx — force-graph Canvas wrapper (Obsidian tag-hub topology).
 */
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'
import ForceGraph from 'force-graph'
import type { KnowledgeCard, KnowledgeGraphData, KnowledgeGraphNode } from '@dshtrading/knowledge'

const CLUSTER_COLORS = [
  '#3b82f6', '#10b981', '#8b5cf6', '#f59e0b', '#ec4899',
  '#06b6d4', '#6366f1', '#14b8a6', '#f97316', '#64748b',
]
const TAG_HUB_COLOR = '#7c8aa0'
const UNTAGGED_CLUSTER = 'untagged'

function getClusterColor(cluster: string): string {
  let hash = 0
  for (let i = 0; i < cluster.length; i++) {
    hash = ((hash << 5) - hash + cluster.charCodeAt(0) * 31 + cluster.charCodeAt(i)) | 0
  }
  return CLUSTER_COLORS[Math.abs(hash) % CLUSTER_COLORS.length] ?? '#64748b'
}

function isTagHub(node: { type?: string } | null | undefined): boolean {
  return node?.type === 'tag'
}

/** Pure tooltip formatter exported for deterministic PBT (BUG-051). */
export function formatKnowledgeNodeLabel(node: KnowledgeGraphNode): string {
  if (isTagHub(node)) return '#' + node.label
  const raw = node.raw
  if (!raw) return node.label
  return `<div style="font-size:11px;padding:6px 10px;background:rgba(26,30,36,0.92);color:#fff;border-radius:4px;box-shadow:0 4px 12px rgba(0,0,0,0.15);max-width:260px;pointer-events:none;"><div style="font-weight:600;margin-bottom:4px;color:#60a5fa;">${node.label}</div><div style="color:#cbd5e1;line-height:1.4;margin-bottom:4px;">${raw.summary}</div><div style="color:#94a3b8;font-size:10px;">${raw.source.author} · ${raw.tags.join(', ')}</div></div>`
}

export interface KnowledgeGraphHandle {
  focusNode(nodeId: string): void
}

export interface KnowledgeGraphProps {
  data: KnowledgeGraphData
  selectedCardId?: string | undefined
  onSelectCard: (card: KnowledgeCard) => void
  onTagClick?: ((tag: string) => void) | undefined
}

const linkEndpoints = (link: { source: string | { id: string }; target: string | { id: string } }) => {
  const s = typeof link.source === 'object' ? link.source.id : link.source
  const t = typeof link.target === 'object' ? link.target.id : link.target
  return [s, t, `${s}__${t}`] as const
}

const nodeRadius = (node: { type?: string; degree?: number }) =>
  isTagHub(node)
    ? Math.min(9, 3.5 + Math.sqrt(node.degree ?? 0) * 0.8)
    : Math.max(3, Math.min(13, 3 + Math.sqrt(node.degree ?? 0) * 2))

export const KnowledgeGraph = forwardRef<KnowledgeGraphHandle, KnowledgeGraphProps>(function KnowledgeGraph(
  { data, selectedCardId, onSelectCard, onTagClick },
  ref,
) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const graphRef = useRef<any>(null)
  const onSelectCardRef = useRef(onSelectCard)
  onSelectCardRef.current = onSelectCard
  const onTagClickRef = useRef(onTagClick)
  onTagClickRef.current = onTagClick
  const selectedCardIdRef = useRef(selectedCardId)
  selectedCardIdRef.current = selectedCardId

  const hoverNodeRef = useRef<KnowledgeGraphNode | null>(null)
  const highlightNodesRef = useRef<Set<string>>(new Set())
  const highlightLinksRef = useRef<Set<string>>(new Set())

  useImperativeHandle(ref, () => ({
    focusNode(nodeId: string) {
      const g = graphRef.current
      if (!g) return
      const target = g.graphData().nodes.find((n: any) => n.id === nodeId)
      if (target && typeof target.x === 'number' && typeof target.y === 'number') {
        g.centerAt(target.x, target.y, 800)
        g.zoom(2.5, 800)
      }
    },
  }))

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const graph = new (ForceGraph as any)(container)
      .width(container.clientWidth || 600)
      .height(container.clientHeight || 400)
      .backgroundColor('transparent')
      .nodeId('id')
      .minZoom(0.15)
      .maxZoom(10)
      .d3VelocityDecay(0.45)
      .d3AlphaDecay(0.028)
      .d3AlphaMin(0.002)
      .nodeVal((n: KnowledgeGraphNode) => nodeRadius(n) ** 2)
      .nodeColor((n: KnowledgeGraphNode) => (isTagHub(n) ? TAG_HUB_COLOR : getClusterColor(n.cluster)))
      .linkColor((l: any) => {
        const [, , key] = linkEndpoints(l)
        if (highlightNodesRef.current.size > 0) {
          return highlightLinksRef.current.has(key) ? 'rgba(59, 130, 246, 0.75)' : 'rgba(200, 205, 215, 0.06)'
        }
        return l.kind === 'related' ? 'rgba(59, 130, 246, 0.5)' : 'rgba(160, 170, 185, 0.18)'
      })
      .linkWidth((l: any) => {
        const [, , key] = linkEndpoints(l)
        if (highlightLinksRef.current.has(key)) return l.kind === 'related' ? 3 : 2
        return l.kind === 'related' ? 1.8 : 0.7
      })
      .nodeLabel(formatKnowledgeNodeLabel)
      .onNodeHover((node: KnowledgeGraphNode | null) => {
        hoverNodeRef.current = node
        highlightNodesRef.current.clear()
        highlightLinksRef.current.clear()
        if (node) {
          highlightNodesRef.current.add(node.id)
          for (const l of graph.graphData().links) {
            const [sId, tId] = linkEndpoints(l)
            if (sId === node.id || tId === node.id) {
              highlightNodesRef.current.add(sId)
              highlightNodesRef.current.add(tId)
              highlightLinksRef.current.add(`${sId}__${tId}`)
              highlightLinksRef.current.add(`${tId}__${sId}`)
            }
          }
        }
        graph.nodeColor(graph.nodeColor()).linkColor(graph.linkColor())
      })
      .onNodeClick((node: KnowledgeGraphNode) => {
        if (isTagHub(node)) onTagClickRef.current?.(node.label)
        else if (node.raw) onSelectCardRef.current(node.raw)
      })
      .nodeCanvasObject((node: any, ctx: CanvasRenderingContext2D, globalScale: number) => {
        const r = nodeRadius(node)
        const hub = isTagHub(node)
        const isHovered = hoverNodeRef.current?.id === node.id
        const isSelected = !hub && selectedCardIdRef.current === node.id
        const isHighlighted = highlightNodesRef.current.has(node.id)
        const hasHover = highlightNodesRef.current.size > 0

        ctx.save()
        if (hasHover && !isHighlighted && !isSelected) ctx.globalAlpha = 0.15
        const color = hub ? TAG_HUB_COLOR : getClusterColor(node.cluster ?? UNTAGGED_CLUSTER)

        if (hub) {
          ctx.beginPath()
          ctx.arc(node.x, node.y, r, 0, Math.PI * 2, false)
          ctx.fillStyle = 'rgba(250, 250, 252, 0.9)'
          ctx.fill()
          ctx.lineWidth = Math.max(1.2, r / 3)
          ctx.strokeStyle = color
          ctx.stroke()
        } else {
          if (isHovered || isSelected) {
            ctx.beginPath()
            ctx.arc(node.x, node.y, r + 4, 0, Math.PI * 2, false)
            ctx.fillStyle = isSelected ? 'rgba(59, 130, 246, 0.3)' : 'rgba(59, 130, 246, 0.2)'
            ctx.fill()
            ctx.lineWidth = 1.5
            ctx.strokeStyle = '#3b82f6'
            ctx.stroke()
          }
          ctx.beginPath()
          ctx.arc(node.x, node.y, r, 0, Math.PI * 2, false)
          ctx.fillStyle = color
          ctx.fill()
          ctx.lineWidth = 1
          ctx.strokeStyle = '#ffffff'
          ctx.stroke()
        }

        if (hub || globalScale > 1.6 || isHovered || isSelected || (isHighlighted && hasHover)) {
          const label = hub ? `#${node.label || ''}` : (node.label || '')
          const fontSize = hub ? Math.max(10, 12 / globalScale) : Math.max(8, Math.min(13, 11 / globalScale))
          ctx.font = `${hub ? 600 : 400} ${fontSize}px sans-serif`
          ctx.textAlign = 'center'
          ctx.textBaseline = 'top'
          const ty = node.y + r + 2
          ctx.lineWidth = 2.5
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)'
          ctx.strokeText(label, node.x, ty)
          ctx.fillStyle = hub ? '#475569' : '#1a1e24'
          ctx.fillText(label, node.x, ty)
        }
        ctx.restore()
      })

    const collideForce = Object.assign((alpha: number) => {
      const nodes = graph.graphData().nodes as any[]
      const radii = nodes.map((n) => nodeRadius(n) + 2.5)
      for (let i = 0; i < nodes.length; i++) {
        const a = nodes[i]
        if (typeof a.x !== 'number' || typeof a.y !== 'number') continue
        for (let j = i + 1; j < nodes.length; j++) {
          const b = nodes[j]
          if (typeof b.x !== 'number' || typeof b.y !== 'number') continue
          let dx = a.x - b.x
          let dy = a.y - b.y
          const dist = Math.hypot(dx, dy) || 0.01
          const minDist = (radii[i] ?? 0) + (radii[j] ?? 0)
          if (dist < minDist) {
            const push = ((minDist - dist) / dist) * alpha * 0.6
            dx *= push
            dy *= push
            const mA = isTagHub(a) ? 0.6 : 1
            const mB = isTagHub(b) ? 0.6 : 1
            a.x += dx * mA
            a.y += dy * mA
            b.x -= dx * mB
            b.y -= dy * mB
          }
        }
      }
    }, { initialize: () => {} })

    graph.d3Force('collide', collideForce)
    graph.d3Force('charge')?.strength(-90).distanceMax(420)
    graph.d3Force('link')
      ?.distance((l: any) => (l.kind === 'related' ? 60 : 78))
      .strength((l: any) => (l.kind === 'related' ? 0.7 : 0.35))
    graph.graphData({ nodes: data.nodes.map((n) => ({ ...n })), links: data.links.map((l) => ({ ...l })) })

    let didFit = false
    graph.onEngineStop(() => {
      if (!didFit) {
        didFit = true
        graphRef.current?.zoomToFit(500, 60)
      }
    })
    graphRef.current = graph

    const ro = new ResizeObserver(() => {
      if (containerRef.current && graphRef.current) {
        graphRef.current.width(containerRef.current.clientWidth)
        graphRef.current.height(containerRef.current.clientHeight)
      }
    })
    ro.observe(container)

    return () => {
      ro.disconnect()
      graphRef.current?._destructor?.()
      graphRef.current = null
    }
  }, [data])

  return <div ref={containerRef} className="dshtrading-knowledge-graph-canvas" style={{ width: '100%', height: '100%' }} />
})
