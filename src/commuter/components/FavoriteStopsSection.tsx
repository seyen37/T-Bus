/**
 * FavoriteStopsSection — 收藏站點區塊。
 *
 * localStorage 只存 stopId，所以打開通勤模式時要把收藏的 id 轉成 BusStop 詳情。
 * 策略：當收藏數量 > 0 時，平行打 /stop/:id 拿詳情，loading 期間用骨架占位。
 */
import { useEffect, useState } from "react";
import type { BusStop } from "../types";
import { getStopDetail } from "../data/tdxClient";
import { StopList } from "./StopList";
import { useT } from "../../i18n";

interface Props {
  stopIds: string[];
  favorites: { has: (id: string) => boolean; toggle: (id: string) => void };
}

export function FavoriteStopsSection({ stopIds, favorites }: Props) {
  const { t } = useT();
  const [stops, setStops] = useState<BusStop[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (stopIds.length === 0) {
      setStops([]);
      return;
    }
    const ac = new AbortController();
    setLoading(true);
    Promise.all(
      stopIds.map((id) =>
        getStopDetail(id, ac.signal).catch(() => null),
      ),
    )
      .then((results) => {
        if (ac.signal.aborted) return;
        const valid: BusStop[] = results.filter((r): r is NonNullable<typeof r> => r !== null);
        setStops(valid);
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [stopIds]);

  if (stopIds.length === 0) return null;

  return (
    <section>
      <h2
        style={{
          margin: "0 0 10px",
          fontSize: 13,
          fontFamily: "monospace",
          letterSpacing: 2,
          color: "rgba(255, 200, 87, 0.8)",
        }}
      >
        {t("fav.heading")}
      </h2>
      {loading && stops.length === 0 ? (
        <div style={{ padding: "16px", color: "rgba(255,255,255,0.4)", fontSize: 13 }}>
          {t("fav.loading")}
        </div>
      ) : (
        <StopList stops={stops} favorites={favorites} emptyLabel={t("fav.fail")} />
      )}
    </section>
  );
}
