import { useEffect, useState } from 'react';
import { CloudRain, RefreshCw } from 'lucide-react';

const DEFAULT_LOCATION = { latitude: 10.7202, longitude: 122.5621 };

function getCoordinates(latitude, longitude) {
  if (latitude == null || longitude == null || latitude === '' || longitude === '') return null;
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { latitude: lat, longitude: lng };
}

export default function WeatherTab({ latitude, longitude }) {
  const [data, setData] = useState({ loading: true, precipitation: null, temperature: null, humidity: null });
  const [position, setPosition] = useState(() => getCoordinates(latitude, longitude));

  useEffect(() => {
    if (position || !('geolocation' in navigator)) return undefined;
    const watchId = navigator.geolocation.watchPosition(
      ({ coords }) => setPosition({ latitude: coords.latitude, longitude: coords.longitude }),
      () => setPosition(null),
      { enableHighAccuracy: true, maximumAge: 60_000 },
    );
    return () => navigator.geolocation.clearWatch(watchId);
  }, [position]);

  useEffect(() => {
    const location = position || getCoordinates(latitude, longitude) || DEFAULT_LOCATION;

    let cancelled = false;
    const load = async () => {
      setData((current) => ({ ...current, loading: true }));
      try {
        const url = new URL('https://api.open-meteo.com/v1/forecast');
        url.searchParams.set('latitude', location.latitude);
        url.searchParams.set('longitude', location.longitude);
        url.searchParams.set('current', 'precipitation,temperature_2m,relative_humidity_2m');
        url.searchParams.set('timezone', 'auto');
        const response = await fetch(url);
        if (!response.ok) throw new Error('Weather request failed');
        const payload = await response.json();
        if (!cancelled) {
          setData({
            loading: false,
            precipitation: Number(payload.current?.precipitation ?? 0),
            temperature: Number(payload.current?.temperature_2m ?? null),
            humidity: Number(payload.current?.relative_humidity_2m ?? null),
          });
        }
      } catch {
        if (!cancelled) setData({ loading: false, precipitation: null, temperature: null, humidity: null });
      }
    };

    load();
    const interval = window.setInterval(load, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [latitude, longitude, position]);

  const raining = data.precipitation > 2;
  return (
    <div className="mx-auto w-full max-w-xl space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-sm font-bold text-white">Live weather analytics</p>
          <p className="text-xs text-white/75">Open-Meteo · updated every minute</p>
        </div>
        <RefreshCw size={16} className={data.loading ? 'animate-spin text-white' : 'text-white/75'} />
      </div>
      {data.loading && <p className="lo-frosted-panel rounded-2xl px-4 py-5 text-center text-sm font-medium text-slate-700">Loading live conditions…</p>}
      {!data.loading && data.precipitation == null && <p className="lo-frosted-panel lo-weather-unavailable rounded-2xl px-4 py-5 text-center text-sm font-semibold">Weather data unavailable.</p>}
      {!data.loading && data.precipitation != null && (
        <>
          <div className="grid grid-cols-3 gap-2.5">
            <div className="lo-frosted-panel min-w-0 rounded-2xl px-2 py-4 text-center"><p className="text-xl font-black text-slate-900">{data.precipitation.toFixed(1)}</p><p className="mt-1 text-[10px] font-bold uppercase tracking-wide text-slate-700">mm rain</p></div>
            <div className="lo-frosted-panel min-w-0 rounded-2xl px-2 py-4 text-center"><p className="text-xl font-black text-slate-900">{Number.isFinite(data.temperature) ? `${data.temperature.toFixed(1)}°` : '—'}</p><p className="mt-1 text-[10px] font-bold uppercase tracking-wide text-slate-700">temperature</p></div>
            <div className="lo-frosted-panel min-w-0 rounded-2xl px-2 py-4 text-center"><p className="text-xl font-black text-slate-900">{Number.isFinite(data.humidity) ? `${Math.round(data.humidity)}%` : '—'}</p><p className="mt-1 text-[10px] font-bold uppercase tracking-wide text-slate-700">humidity</p></div>
          </div>
          <div className={`lo-frosted-panel ${raining ? 'lo-weather-rain' : ''} flex items-start gap-3 rounded-2xl p-4`}>
            <CloudRain size={18} className={raining ? 'text-red-500' : 'text-emerald-500'} />
            <div>
              <p className={`text-sm font-bold ${raining ? 'text-red-700' : 'text-slate-900'}`}>{raining ? 'Rain detected — higher passenger demand expected.' : 'No significant rain detected.'}</p>
              <p className="mt-1 text-xs leading-relaxed text-slate-700">{raining ? 'Drivers and commuters should expect possible delays and increased demand.' : 'Operating conditions currently show no major rain impact.'}</p>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
