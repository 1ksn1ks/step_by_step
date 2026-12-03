import './dprcap.js';
import './keyboardlayout.js';
import './ipfsimage.js';
import './historyLayers.js';
import './map.js';
import './toast.js';
import './fieldclear.js';
import './fieldring.js';
import './loaderprogress.js';
import './popupanim.js';
import './cssLogic.js'
import './marker.js';
import './joystick.js';
import './threejs.js';
import './web3.js'
import './coorddisplay.js'
import './localtime.js'
import './P2PModel.js'
import './visibility.js'
import './globemode.js'
import './mappalette.js'
import './loadP2PModels.js'
import './loadUFOModel.js'
import './extracttopic.js'
import './rest.js'
import './uploadmedia.js'
import './drawpreview.js'
// Gated post picker on the Draw form (off unless VITE_MONETIZE=1).
import './gatedui.js'
// Up to four pictures per post in the draw form (after the uploader).
import './postgallery.js'
// 📚 STACK > Start new month (a year topic's monthly archive).
import './monthstack.js'
import './chatimage.js'
import './profilepreview.js'
import './setinitialxyz.js'
import './poiinfo.js'
import './drawhere.js'
import './onboarding.js'
import './loadBio4PIC.js'
import './topicchat.js'
import './encryptedtopicchat.js'
import './LOADcolumn.js'
import './topiccacheui.js'
import './handlegofilter.js'
import './search.js'
import './caretview.js'
// Chat pages: the rows above the messages slide away while reading up.
import './chathead.js'
import './followsuggest.js'
import './domaintimeleft.js'
import './perf.js'
import './installapp.js'
import './openplace.js'
import './feedlayout.js'
import './inscribebutton.js'
import './mintpanel.js'
import './mintnft.js'
import './minthashinal.js'

window.restrictLength = function(input, maxLength) {
    if (input.value.length > maxLength) {
      input.value = input.value.slice(0, maxLength);
    }
  };