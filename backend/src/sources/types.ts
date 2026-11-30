export type SourceId = 'bmtc' | 'chalo';

export interface NormalizedVehicleRecord {
  vehicleId: number;
  plate: string;
  routeId: number;
  routeNo?: string;
  lat: number;
  lng: number;
  fixTs: number;
  rawTs?: string;
  speedKmh?: number;
  heading?: number;
  serviceType: string;
  serviceTypeId?: number;
  tripState?: number;
  staleFlag?: number;
  nextStop?: string;
  eta?: string;
  direction?: 'UP' | 'DOWN';
  sourceId: SourceId;
}

export interface RouteFetchResult {
  vehicles: NormalizedVehicleRecord[];
  upStops?: any[];
  downStops?: any[];
  upRouteId?: number;
  downRouteId?: number;
  isEmpty?: boolean;
  raw?: any;
}

export interface SourceAdapter {
  readonly id: SourceId;
  readonly name: string;
  isConfigured(): boolean;
  fetchRoute(routeId: number, retries?: number): Promise<RouteFetchResult>;
  fetchBulk(bbox?: [number, number, number, number]): Promise<NormalizedVehicleRecord[]>;
}
