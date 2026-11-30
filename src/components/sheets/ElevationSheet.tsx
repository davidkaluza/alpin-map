import { useState } from 'react';
import { Clock, Mountain, MoveVertical, Ruler, TrendingDown, TrendingUp, Wand2 } from 'lucide-react';
import type { Coordinate, Tour } from '../../types';
import { Sheet } from '../ui/Sheet';
import { Button, Stat } from '../ui/controls';
import { useToast } from '../ui/Toast';
import { fillTourElevation, needsElevation } from '../../services/terrainElevation';
import { ElevationProfile } from '../ElevationProfile';
import { formatHours } from '../../lib/geo';

interface Props {
  open: boolean;
  onClose: () => void;
  tour: Tour | null;
  hoverCoordinate: Coordinate | null;
  onHoverCoordinate: (c: Coordinate | null) => void;
  onSelectCoordinate: (c: Coordinate) => void;
  progressIndex: number | null;
  /** Saves a changed custom tour (elevations added) */
  onUpdateTour: (tour: Tour) => void;
}

export function ElevationSheet({ open, onClose, tour, hoverCoordinate, onHoverCoordinate, onSelectCoordinate, progressIndex, onUpdateTour }: Props) {
  const [filling, setFilling] = useState(false);
  const toast = useToast();
  const eles = tour?.coordinates.map((c) => c.ele).filter((e): e is number => e !== undefined) ?? [];
  const max = eles.length ? Math.round(Math.max(...eles)) : 0;
  const min = eles.length ? Math.round(Math.min(...eles)) : 0;
  return (
    <Sheet open={open && !!tour} onClose={onClose} title="Höhenprofil" subtitle={tour?.title} icon={<Mountain className="h-5 w-5" />}>
      {tour && (
        <>
          <div className="mb-4 rounded-[20px] bg-white/[0.04] p-2 ring-1 ring-white/[0.06]">
            <ElevationProfile tour={tour} hoverCoordinate={hoverCoordinate} onHoverCoordinate={onHoverCoordinate} onSelectCoordinate={onSelectCoordinate} progressIndex={progressIndex} />
          </div>
          {tour.isCustom && needsElevation(tour.coordinates) ? (
            <div className="mb-4 rounded-2xl bg-amber-400/[0.08] p-3 ring-1 ring-amber-300/20">
              <p className="mb-3 text-[13px] leading-snug text-amber-100/90">Diese Tour enthält keine Höhendaten. Sie lassen sich aus dem Geländemodell ergänzen (ca. 30 m Auflösung).</p>
              <Button
                variant="primary"
                size="sm"
                disabled={filling}
                icon={<Wand2 className="h-4 w-4" />}
                onClick={async () => {
                  setFilling(true);
                  try {
                    const updated = await fillTourElevation(tour);
                    onUpdateTour(updated);
                    toast(`Höhenprofil ergänzt: ↑${updated.ascentM} m ↓${updated.descentM} m`);
                  } catch {
                    toast('Höhendaten gerade nicht erreichbar – bitte online erneut versuchen', 'error');
                  } finally {
                    setFilling(false);
                  }
                }}
              >
                {filling ? 'Ergänze …' : 'Höhen ergänzen'}
              </Button>
            </div>
          ) : (
            <p className="mb-4 px-1 text-[12px] text-slate-500">
              Finger über das Profil ziehen – die Position wird auf der Karte markiert.
              {tour.elevationFromTerrain && ' Höhen aus dem Geländemodell ergänzt.'}
            </p>
          )}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <Stat label="Distanz" value={tour.distanceKm} decimals={1} unit="km" icon={<Ruler className="h-3 w-3" />} />
            <Stat label="Gehzeit" value={formatHours(tour.estimatedHours)} icon={<Clock className="h-3 w-3" />} />
            <Stat label="Aufstieg" value={tour.ascentM} unit="m" icon={<TrendingUp className="h-3 w-3" />} tone="text-emerald-300" />
            <Stat label="Abstieg" value={tour.descentM} unit="m" icon={<TrendingDown className="h-3 w-3" />} tone="text-sky-300" />
            <Stat label="Höchster Punkt" value={max} unit="m" icon={<Mountain className="h-3 w-3" />} tone="text-amber-300" />
            <Stat label="Tiefster Punkt" value={min} unit="m" icon={<MoveVertical className="h-3 w-3" />} />
          </div>
          {tour.description && <p className="mt-4 px-1 text-[14px] leading-relaxed text-slate-300">{tour.description}</p>}
        </>
      )}
    </Sheet>
  );
}
