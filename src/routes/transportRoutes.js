const express = require('express');
const router = express.Router();

const { requireAuth } = require('../middleware/authMiddleware');

// PT03: temporary commercial map, unrelated to trip tracking.
const online = require('../services/transportOnlineService').createOnlineHandlers(require('../config/db').pool);
router.get('/online-trucks',requireAuth,online.list);
router.get('/online-trucks/:truck_id',requireAuth,online.detail);
router.get('/trucks/:truck_id/online',requireAuth,online.mine);
router.post('/trucks/:truck_id/online/start',requireAuth,online.start);
router.put('/trucks/:truck_id/online/refresh',requireAuth,online.refresh);
router.delete('/trucks/:truck_id/online',requireAuth,online.stop);


// PT01.02 — administration only; ownership and trip access remain unchanged.
const fleet = require('../services/transportFleetService').createFleetHandlers(require('../config/db').pool);
router.post('/fleets', requireAuth, fleet.create);
router.get('/fleets', requireAuth, fleet.list);
router.post('/fleets/invitations/preview', requireAuth, fleet.previewInvite);
router.post('/fleets/invitations/accept', requireAuth, fleet.acceptInvite);
router.put('/fleets/:fleet_id', requireAuth, fleet.update);
router.delete('/fleets/:fleet_id', requireAuth, fleet.archive);
router.get('/fleets/:fleet_id/trucks', requireAuth, fleet.trucks);
router.post('/fleets/:fleet_id/trucks', requireAuth, fleet.linkOwn);
router.delete('/fleets/:fleet_id/trucks/:truck_id', requireAuth, fleet.unlink);
router.post('/fleets/:fleet_id/invitations', requireAuth, fleet.invite);
router.get('/fleets/:fleet_id/invitations', requireAuth, fleet.invitations);
router.delete('/fleets/:fleet_id/invitations/:invite_id', requireAuth, fleet.revokeInvite);


const upload =
  require('../middleware/uploadMiddleware');

const {
  getTripTrackingSettings,
  setTripTrackingSettings,
  registerTruck,
  registerFleetTruck,
  getMyTrucks,
  getMyTruck,
  toggleTruckAvailability,
  updateMyTruck,
  createTripCashbox,
  addTripCashboxItem,
  getTripCashbox,
  getMyTripCashboxes,
  getMyTruckReviews,  
  closeTripCashbox,  
  createGuide,
  getMyGuides,
  getSharedGuide,
  createTransportRequest,
  getOpenTransportRequests,
  createTransportNegotiation,
  getFleetNegotiations,
  sendTransportMessage,
  uploadTransportAttachment,
  getTransportNegotiationDetails,
  getTransportRoutePoints,
  getTransportMessages,
  getMyTransportRequests,
  getRequestNegotiations, 
  acceptTransportNegotiation, 
  createTransportPayment,
  createDispatch,
  prepareTrip,
  saveTracking,
  getTripTracking,
  getMyTrips,
  getMyIncomingTrips,
  getMyOpenNegotiations,
  getTripMapData,
  startTrip,
  finishTrip,
  createDeliveryReport,
  getGuideByNegotiation,
  archiveTransportNegotiation,
  getMyTripsHistory,
  getRequesterTripsHistory,
  getTransportDashboard,
  rejectTransportRequest,
  cancelTransportRequest,
  createSavedLocation,
  getMySavedLocations,
  deleteSavedLocation,
  shareLocation,
  importLocation,
  previewLocationForEstancia,
  publishEstanciaRouteCopy,
  previewEstanciaRouteCopy,
  createLocationRoute,
  getLocationRoutes, 
  getSharedTripMap, 
  getRequesterTrips,  
  createPublicTracking,
  getPublicTracking,
  disablePublicTracking, 
  createTransportReview,
  getMyRatings,
  getTransportConsent,
  acceptTransportConsent,
} = require('../controllers/transportController');

router.post(
  '/register-truck',
  requireAuth,
  registerTruck
);

router.post('/trucks', requireAuth, registerFleetTruck);
router.get('/my-trucks', requireAuth, getMyTrucks);

router.get(
  '/my-truck',
  requireAuth,
  getMyTruck
);


router.put(
  '/update-my-truck',
  requireAuth,
  updateMyTruck
);

router.put(
  '/truck/availability',
  requireAuth,
  toggleTruckAvailability
);

router.post(
  '/create-trip-cashbox',
  requireAuth,
  createTripCashbox
);

router.post(
  '/trip-cashbox-item',
  requireAuth,
  addTripCashboxItem
);

router.get(
  '/trip-cashbox/:negotiation_id',
  requireAuth,
  getTripCashbox
);

router.get(
  '/my-trip-cashboxes',
  requireAuth,
  getMyTripCashboxes
);

router.get(
  '/my-truck-reviews',
  requireAuth,
  getMyTruckReviews
);

router.put(
  '/close-trip-cashbox',
  requireAuth,
  closeTripCashbox
);

router.post(
  '/create-guide',
  requireAuth,
  createGuide
);

router.get(
  '/my-guides',
  requireAuth,
  getMyGuides
);

router.get(
  '/shared-guide/:token',
  getSharedGuide
);

router.post(
  '/create-public-tracking/:negotiation_id',
  requireAuth,
  createPublicTracking
);

router.get(
  '/public-track/:token',
  getPublicTracking
);

router.put(
  '/disable-public-tracking',
  requireAuth,
  disablePublicTracking
);

router.post(
  '/create-request',
  requireAuth,
  createTransportRequest
);

router.get(
  '/open-requests',
  requireAuth,
  getOpenTransportRequests
);

router.get('/fleets/:fleet_id/negotiations', requireAuth, getFleetNegotiations);

router.post(
  '/create-negotiation',
  requireAuth,
  createTransportNegotiation
);

router.post(
  '/upload-attachment',
  requireAuth,
  upload.single('file'),
  uploadTransportAttachment
);

router.post(
  '/send-message',
  requireAuth,
  sendTransportMessage
);

router.get(
  '/messages/:negotiation_id',
  requireAuth,
  getTransportMessages
);

router.get(
  '/negotiation-details/:negotiation_id',
  requireAuth,
  getTransportNegotiationDetails
);

router.get(
  '/my-requests',
  requireAuth,
  getMyTransportRequests
);

router.get(
  '/request-negotiations/:request_id',
  requireAuth,
  getRequestNegotiations
);

router.post(
  '/accept-negotiation',
  requireAuth,
  acceptTransportNegotiation
);

router.post(
  '/create-payment',
  requireAuth,
  createTransportPayment
);

router.get(
  '/my-trips',
  requireAuth,
  getMyTrips
);

router.get(
  '/my-open-negotiations',
  requireAuth,
  getMyOpenNegotiations
);

router.get(
  '/incoming-trips',
  requireAuth,
  getMyIncomingTrips
);

router.post(
  '/prepare-trip',
  requireAuth,
  prepareTrip
);

router.post(
  '/create-dispatch',
  requireAuth,
  createDispatch
);

router.post(
  '/save-tracking',
  requireAuth,
  saveTracking
);

router.post(
  '/start-trip',
  requireAuth,
  startTrip
);

router.post(
  '/finish-trip',
  requireAuth,
  finishTrip
);

router.post(
  '/delivery-report',
  requireAuth,
  createDeliveryReport
);

router.post(
  '/archive-negotiation',
  requireAuth,
  archiveTransportNegotiation
);

router.get(
  '/my-trips-history',
  requireAuth,
  getMyTripsHistory
);

router.get(
  '/requester-trips-history',
  requireAuth,
  getRequesterTripsHistory
);

router.get(
  '/trip-tracking/:negotiation_id',
  requireAuth,
  getTripTracking
);

router.get(
  '/trip-map/:negotiationId',
  requireAuth,
  getTripMapData
);

router.get(
  '/guide/:negotiationId',
  requireAuth,
  getGuideByNegotiation
);

router.get(
  '/dashboard',
  requireAuth,
  getTransportDashboard
);

router.post(
  '/reject-request',
  requireAuth,
  rejectTransportRequest
);

router.post(
  '/cancel-request',
  requireAuth,
  cancelTransportRequest
);

router.post(
  '/saved-locations',
  requireAuth,
  createSavedLocation
);

router.get(
  '/saved-locations',
  requireAuth,
  getMySavedLocations
);

router.delete(
  '/saved-locations/:id',
  requireAuth,
  deleteSavedLocation
);

router.post(
  '/share-location',
  requireAuth,
  shareLocation
);

router.post('/publish-estancia-route-copy', express.json({limit:'125kb'}), publishEstanciaRouteCopy);
router.post('/preview-estancia-route-copy', previewEstanciaRouteCopy);

router.post(
  '/preview-location-for-estancia',
  previewLocationForEstancia
);

router.post(
  '/import-location',
  requireAuth,
  importLocation
);

router.post(
  '/create-location-route',
  requireAuth,
  createLocationRoute
);

router.get(
  '/location-routes/:saved_location_id',
  requireAuth,
  getLocationRoutes
);

router.get(
  '/request-routes/:request_id',
  requireAuth,
  getTransportRoutePoints
);

router.get(
  '/shared-trip-map/:negotiation_id',
  requireAuth,
  getSharedTripMap
);

router.get(
  '/requester-trips',
  requireAuth,
  getRequesterTrips
);

router.post(
  '/create-review',
  requireAuth,
  createTransportReview
);

router.get(
  '/my-ratings',
  requireAuth,
  getMyRatings
);

router.get(
  '/consent',
  requireAuth,
  getTransportConsent
);

router.post(
  '/consent',
  requireAuth,
  acceptTransportConsent
);

router.get('/trip-tracking-settings/:negotiation_id',requireAuth,getTripTrackingSettings);
router.put('/trip-tracking-settings/:negotiation_id',requireAuth,setTripTrackingSettings);

module.exports = router;