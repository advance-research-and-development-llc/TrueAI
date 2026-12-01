import { Fragment, useEffect, useRef, useState } from 'react'
import { Message } from '@/lib/types'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { TooltipProvider } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { User, Robot } from '@phosphor-icons/react'
import { motion } from 'framer-motion'
import { MessageActions } from './MessageActions'

interface MessageBubbleProps {
  message: Message
  isStreaming?: boolean
  markdownEnabled?: boolean
  showTimestamp?: boolean
  showAvatar?: boolean
  onEdit?: (messageId: string, newContent: string) => void
  onDelete?: (messageId: string) => void
  onRegenerate?: (messageId: string) => void
  onExport?: (message: Message) => void
}

/**
 * Safe inline Markdown renderer (no `dangerouslySetInnerHTML`): handles
 * inline code, **bold**, and *italic* segments while keeping whitespace
 * intact.
 */
function renderInlineMarkdown(text: string): React.ReactNode {
  const parts = text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g)
  if (parts.length === 1) return text
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={idx}
          className="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[0.9em]"
        >
          {part.slice(1, -1)}
        </code>
      )
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold">
          {part.slice(2, -2)}
        </strong>
      )
    }
    return <Fragment key={idx}>{part}</Fragment>
  })
}

/**
 * Safe block Markdown renderer for assistant replies: renders fenced
 * code blocks (` ```lang ... ``` `) as styled `<pre><code>` blocks and
 * non-code segments with inline Markdown formatting and preserved newlines.
 */
function renderFormattedContent(content: string): React.ReactNode {
  if (!content.includes('```') && !content.includes('`') && !content.includes('**')) {
    return content
  }
  const segments = content.split(/(```[a-zA-Z0-9_-]*\n[\s\S]*?```)/g)
  if (segments.length === 1) {
    return renderInlineMarkdown(content)
  }
  return segments.map((seg, idx) => {
    const match = /^```([a-zA-Z0-9_-]*)\n([\s\S]*?)```$/.exec(seg)
    if (match) {
      const lang = match[1]
      const code = match[2].replace(/\n$/, '')
      return (
        <div key={idx} className="my-2 overflow-hidden rounded-lg border border-border/60 bg-background/80">
          {lang && (
            <div className="border-b border-border/50 bg-muted/40 px-3 py-1 font-mono text-[11px] text-muted-foreground">
              {lang}
            </div>
          )}
          <pre className="overflow-x-auto p-3 font-mono text-xs sm:text-sm leading-relaxed">
            <code>{code}</code>
          </pre>
        </div>
      )
    }
    if (!seg) return null
    return <Fragment key={idx}>{renderInlineMarkdown(seg)}</Fragment>
  })
}

export function MessageBubble({ 
  message, 
  isStreaming,
  markdownEnabled = true,
  showTimestamp = true,
  showAvatar = true,
  onEdit,
  onDelete,
  onRegenerate,
  onExport
}: MessageBubbleProps) {
  const isUser = message.role === 'user'
  const isSystem = message.role === 'system'
  const [isHovered, setIsHovered] = useState(false)
  const touchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (touchTimerRef.current !== null) {
        clearTimeout(touchTimerRef.current)
      }
    }
  }, [])

  const shouldRenderMarkdown = markdownEnabled && !isUser && !isSystem

  return (
    <TooltipProvider>
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
        className={cn(
          'flex gap-3 sm:gap-3 my-3 sm:my-4 group',
          isUser && 'flex-row-reverse'
        )}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        onTouchStart={() => {
          if (touchTimerRef.current !== null) clearTimeout(touchTimerRef.current)
          setIsHovered(true)
        }}
        onTouchEnd={() => {
          if (touchTimerRef.current !== null) clearTimeout(touchTimerRef.current)
          touchTimerRef.current = setTimeout(() => setIsHovered(false), 2500)
        }}
        onTouchCancel={() => {
          if (touchTimerRef.current !== null) clearTimeout(touchTimerRef.current)
          setIsHovered(false)
        }}
      >
        {showAvatar && (
          <motion.div
            whileHover={{ scale: 1.05 }}
            whileTap={{ scale: 0.95 }}
            transition={{ duration: 0.2 }}
          >
            <Avatar className={cn(
              'h-8 w-8 sm:h-9 sm:w-9 shrink-0 ring-2 ring-transparent transition-all duration-200',
              isSystem && 'opacity-50',
              isHovered && !isSystem && 'ring-accent/30'
            )}>
              <AvatarFallback className={cn(
                'transition-colors duration-200',
                isUser && 'bg-accent text-accent-foreground',
                !isUser && 'bg-primary text-primary-foreground'
              )}>
                {isUser ? <User weight="bold" size={18} /> : <Robot weight="bold" size={18} />}
              </AvatarFallback>
            </Avatar>
          </motion.div>
        )}

        <div className={cn(
          'flex flex-col gap-1 max-w-[85%] sm:max-w-[80%]',
          isUser && 'items-end'
        )}>
          <div className="relative">
            <motion.div
              className={cn(
                'px-3.5 sm:px-4 py-2.5 sm:py-3 rounded-2xl transition-all duration-200',
                isUser && 'bg-accent text-accent-foreground',
                !isUser && 'bg-card text-card-foreground border border-border',
                isSystem && 'bg-muted text-muted-foreground italic',
                isHovered && !isStreaming && 'shadow-lg'
              )}
              whileHover={{ scale: 1.01 }}
              whileTap={{ scale: 0.99 }}
              transition={{ duration: 0.2 }}
            >
              <div className="text-[15px] sm:text-base leading-relaxed whitespace-pre-wrap break-words">
                {shouldRenderMarkdown
                  ? renderFormattedContent(message.content)
                  : message.content}
                {isStreaming && (
                  <motion.span
                    className="inline-block w-2 h-4 ml-1 bg-current rounded-sm"
                    animate={{ opacity: [1, 0.3, 1] }}
                    transition={{ duration: 1, repeat: Infinity }}
                  />
                )}
              </div>
            </motion.div>

            <MessageActions
              message={message}
              onEdit={onEdit}
              onDelete={onDelete}
              onRegenerate={onRegenerate}
              onExport={onExport}
              isVisible={isHovered && !isStreaming}
              position={isUser ? 'right' : 'left'}
            />
          </div>
          
          {showTimestamp && (
            <motion.span
              className="text-[11px] sm:text-[13px] text-muted-foreground px-2"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ delay: 0.1 }}
            >
              {new Date(message.timestamp).toLocaleTimeString([], { 
                hour: '2-digit', 
                minute: '2-digit' 
              })}
              {message.model && ` • ${message.model}`}
            </motion.span>
          )}
        </div>
      </motion.div>
    </TooltipProvider>
  )
}
