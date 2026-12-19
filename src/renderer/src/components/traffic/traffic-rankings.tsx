import { calcTraffic } from '@renderer/utils/calc'
import type { AggregatedData } from '@renderer/utils/dataUsage'
import React from 'react'

interface Props {
  title: string
  data: AggregatedData[]
  selectedRow: string | null
  onSelect: (label: string) => void
}

const TrafficRankings: React.FC<Props> = ({ title, data, selectedRow, onSelect }) => {
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col">
      <h3 className="mb-2 shrink-0 text-sm font-semibold text-foreground">{title}</h3>
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-1 custom-scrollbar">
        {data.length === 0 ? (
          <div className="py-8 text-center text-sm text-foreground/50">—</div>
        ) : (
          data.map((row) => {
            const isSelected = selectedRow === row.label
            return (
              <div
                key={row.label}
                onClick={() => onSelect(row.label)}
                className={`flex cursor-pointer flex-col gap-1 rounded-lg px-2.5 py-2 transition-colors hover:bg-foreground/5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 ${
                  isSelected ? 'bg-primary/10' : ''
                }`}
              >
                <span
                  title={row.label}
                  className={`min-w-0 flex-1 truncate font-mono text-xs font-medium ${
                    isSelected ? 'text-primary' : 'text-foreground'
                  }`}
                >
                  {row.label}
                </span>
                <div className="flex shrink-0 items-center justify-between gap-3 sm:justify-end sm:gap-2">
                  <div className="flex items-center gap-3 text-[11px] font-bold text-foreground/50 sm:gap-2">
                    <span className="whitespace-nowrap tabular-nums sm:w-22 sm:text-right">
                      ↑ {calcTraffic(row.upload)}
                    </span>
                    <span className="whitespace-nowrap tabular-nums sm:w-22 sm:text-right">
                      ↓ {calcTraffic(row.download)}
                    </span>
                  </div>
                  <span
                    className={`whitespace-nowrap text-right text-xs font-bold tabular-nums sm:w-20 ${
                      isSelected ? 'text-primary' : 'text-foreground/80'
                    }`}
                  >
                    {calcTraffic(row.total)}
                  </span>
                </div>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

export default TrafficRankings
