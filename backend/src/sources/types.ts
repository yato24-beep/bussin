export type SourceId = 'bmtc' | 'chalo';

export type SourceEndpoint =
  | 'bmtc_route'
  | 'bmtc_vehicle'
  | 'chalo_socket'
  | 'chalo_nearby'
  | 'chalo_vasudha'
  | 'chalo_eta';

export type TimestampConfidence = 'verified_gps' | 'source_reported' | 'inferred_receive';

export type DeliveryKind = 'push' | 'sub_ack' | 'once' | 'poll';

export interface NormalizedVehicleRecord {
  vehicleId: number;
  stableId?: string;
  providerVehicleId?: string;
  providerTripId?: string;
  providerRouteId?: string;
  plate: string;
  routeId: number;
  routeNo?: string;
  lat: number;
  lng: number;
  fixTs: number;
  sourceFixAt?: number | null;
  providerResponseAt?: number;
  receivedTs?: number;
  processedAt?: number;
  timestampConfidence?: TimestampConfidence;
  deliveryKind?: DeliveryKind;
  rawTs?: string;
  speedKmh?: number;
  heading?: number;
  serviceType: string;
  serviceTypeId?: number;
  tripState?: number;
  staleFlag?: number;
  isHalted?: boolean;
  bmtcVehicleId?: number;
  chaloRouteId?: string;
  chaloVehicleId?: string;
  chaloDeviceId?: string;
  streamId?: string;
  operatorId?: string;
  agency?: string;
  gpsSrc?: string;
  lowConfidence?: boolean;
  nextStopId?: string;
  nextStop?: string;
  eta?: string;
  etaSec?: number;
  direction?: 'UP' | 'DOWN';
  sourceId: SourceId;
  sourceEndpoint?: SourceEndpoint;
  rawMeta?: Record<string, any>;
}
