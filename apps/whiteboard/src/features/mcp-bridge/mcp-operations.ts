import { randomNonce } from '../board-core/merge'

export type ArchitectureTemplateType =
  'microservice' | 'database_cluster' | 'api_gateway' | 'queue' | 'client_frontend' | 'auth_service' | 'cloud_storage'

export interface AutoLayoutOptions {
  layout: 'horizontal' | 'vertical' | 'grid'
  ids?: string[]
  spacing?: number
  columns?: number
  startX?: number
  startY?: number
}

/** A labelled box plus a caption inside its lower part. */
type TemplateSpec = {
  label: string
  caption: string
  width: number
  height: number
  /** Caption offset from the box top. */
  captionY: number
  stroke: string
  background: string
  captionColor: string
}

const templates: Record<ArchitectureTemplateType, TemplateSpec> = {
  microservice: {
    label: 'Microservice',
    caption: 'Service · REST / gRPC API',
    width: 220,
    height: 100,
    captionY: 68,
    stroke: '#2563eb',
    background: '#eff6ff',
    captionColor: '#64748b',
  },
  database_cluster: {
    label: 'Database Cluster',
    caption: 'PostgreSQL · Primary/Replica',
    width: 200,
    height: 110,
    captionY: 74,
    stroke: '#059669',
    background: '#ecfdf5',
    captionColor: '#047857',
  },
  api_gateway: {
    label: 'API Gateway',
    caption: 'Reverse Proxy · Auth · Rate Limit',
    width: 240,
    height: 90,
    captionY: 56,
    stroke: '#7c3aed',
    background: '#f5f3ff',
    captionColor: '#6d28d9',
  },
  queue: {
    label: 'Message Queue',
    caption: 'Event Bus · Kafka / RabbitMQ',
    width: 210,
    height: 85,
    captionY: 54,
    stroke: '#d97706',
    background: '#fffbeb',
    captionColor: '#b45309',
  },
  client_frontend: {
    label: 'Frontend Client',
    caption: 'Web / Mobile Application',
    width: 190,
    height: 95,
    captionY: 62,
    stroke: '#0284c7',
    background: '#f0f9ff',
    captionColor: '#0369a1',
  },
  auth_service: {
    label: 'Auth & Identity',
    caption: 'OAuth2 · OIDC · JWT Tokens',
    width: 210,
    height: 95,
    captionY: 62,
    stroke: '#dc2626',
    background: '#fef2f2',
    captionColor: '#b91c1c',
  },
  cloud_storage: {
    label: 'Object Storage',
    caption: 'S3 / GCS · Media Assets',
    width: 190,
    height: 90,
    captionY: 56,
    stroke: '#0891b2',
    background: '#ecfeff',
    captionColor: '#0e7490',
  },
}

export function generateArchitecturalTemplate(
  template: ArchitectureTemplateType,
  x = 200,
  y = 200,
  customLabel?: string,
): Array<Record<string, unknown>> {
  const seed = randomNonce() % 1_000_000
  const spec = Object.hasOwn(templates, template) ? templates[template] : undefined
  if (!spec)
    return [
      {
        type: 'rectangle',
        x,
        y,
        width: 200,
        height: 100,
        strokeColor: '#334155',
        backgroundColor: '#f8fafc',
        fillStyle: 'solid',
        strokeWidth: 2,
        label: { text: customLabel || 'Component', fontSize: 16 },
        seed,
      },
    ]
  return [
    {
      type: 'rectangle',
      x,
      y,
      width: spec.width,
      height: spec.height,
      strokeColor: spec.stroke,
      backgroundColor: spec.background,
      fillStyle: 'solid',
      strokeWidth: 2,
      roughness: 1,
      roundness: { type: 3 },
      label: { text: customLabel || spec.label, fontSize: 16 },
      seed,
    },
    {
      type: 'text',
      x: x + 16,
      y: y + spec.captionY,
      text: spec.caption,
      fontSize: 12,
      strokeColor: spec.captionColor,
      seed: seed + 1,
    },
  ]
}

export function computeAutoLayout(allElements: any[], options: AutoLayoutOptions): any[] {
  const targetIds = options.ids && options.ids.length > 0 ? new Set(options.ids) : null
  const nodes = allElements.filter((e) => !e.isDeleted && e.type !== 'arrow' && (!targetIds || targetIds.has(e.id)))
  if (nodes.length === 0) return allElements

  const spacing = options.spacing ?? 80
  const minX = Math.min(...nodes.map((n) => n.x))
  const minY = Math.min(...nodes.map((n) => n.y))
  const startX = options.startX ?? minX
  const startY = options.startY ?? minY

  const maxW = Math.max(...nodes.map((n) => n.width || 150))
  const maxH = Math.max(...nodes.map((n) => n.height || 100))

  const newPositions = new Map<string, { x: number; y: number }>()

  if (options.layout === 'horizontal') {
    let currX = startX
    for (const node of nodes) {
      newPositions.set(node.id, { x: currX, y: startY + (maxH - (node.height || 100)) / 2 })
      currX += (node.width || 150) + spacing
    }
  } else if (options.layout === 'vertical') {
    let currY = startY
    for (const node of nodes) {
      newPositions.set(node.id, { x: startX + (maxW - (node.width || 150)) / 2, y: currY })
      currY += (node.height || 100) + spacing
    }
  } else if (options.layout === 'grid') {
    const cols = Math.max(1, options.columns ?? 3)
    nodes.forEach((node, i) => {
      const col = i % cols
      const row = Math.floor(i / cols)
      newPositions.set(node.id, {
        x: startX + col * (maxW + spacing),
        y: startY + row * (maxH + spacing),
      })
    })
  }

  return allElements.map((el) => {
    if (newPositions.has(el.id)) {
      const pos = newPositions.get(el.id)!
      return {
        ...el,
        x: pos.x,
        y: pos.y,
        version: (el.version ?? 1) + 1,
        versionNonce: randomNonce(),
      }
    }
    return el
  })
}
