import {
  getTopicInfo,
    generatePrivateAndPublicKey,
     createTopic,
      updateTopic} from './hedera'
import { sendMessage, reportMarker, BACKEND_URL } from './msgbackend'
import { getTopicData as getMessages } from './topicdata'
import {adjustTextareaHeight} from './adjusttextarea'
import { loadedDomains } from './loaddomains';
import { loadAllData, showOwnProfile, profileTopics, profileSwaps, profileSwapBios } from './loadalladata';
import { swapProfileAction } from './server/swapprofile.js';
import { swapBioAction, swapBioMessage } from './server/swapbio.js';
import { capMessageField } from './bytecap.js';
import { associationCutWarning, associationMirrorPaths } from './swapoffer.js';
import { bareAccount } from './donationmath.js';
import { clearGatedDraft, gatedSubmit, readGatedDraft, setGatedDraft, setGatedLock, waitPostConsensusTs } from './gatedpost.js';
import { dropGatedRetry, keepGatedRetry } from './gatedui.js';
import { connectProfileTopic, removeProfileTopic } from './followtopic';
import { debounce } from './debounce';
import { parsePrivateKey, decryptMessage, parsePublicKey, encryptMessage, encryptWithPassword, decryptWithPassword, encryptMessagePq, findMlkemPin } from './sodium' 
import { allLoadedMessages, storeTopicCommentPin } from './processallmessages';
import { handleAllMessages, mapTopic } from './handleallmessages';
import { connectedAccount, signer } from './web3';
import { PrivateKey } from '@hashgraph/sdk';
import { isValidUrl } from './ISVALIDURL.JS';
import { toast } from './toast';
import { HCS_CHUNK_SIZE, HCS_MESSAGE_MAX_BYTES, HCS_TOO_LONG, formatHcsUsage, utf8ByteLength, normalizeMessageNewlines } from './hcschunks.js';
import { refreshFilterTimeButtons } from './drawdate.js';
import { POST_IMAGES_BUSY, draftPending, postCover, postImageArray } from './postimages.js';
import { pendingChatImage, chatImageBusy, clearPendingChatImage, topicChatWire } from './chatimage.js';
import { stackedTopicRules } from './topicrules.js';
import { STACK_MAX, activeStack, addTopicMessage, adminsFromMemo, appIconConfigMessage, autoplayConfigMessage, cleanTopicIds, commentPinConfigMessage, pinStacksConfigMessage, currentPinnedStacks, currentAppIcon, currentAutoplayNft, currentCommentPinNfts, currentTopicBio, currentTopicName, currentInitialXYZ, isTopicId, removeTopicMessage } from './loadcurrenttopic.js';
import { parsePinInput, validatePinTokens } from './commentpin.js';
import { readUniqueNft, rememberTopicAutoplay } from './coverautoplay.js';
import { isOwnR2Image } from './r2public.js';
import { isAppIconFile, squareCenterFile } from './imagecompress.js';
import { sealGatedFile, uploadFace, uploadPostImage } from './uploadmedia.js';




document.getElementById("submit-button-Create_New_Topic").addEventListener("click", async () => {
   try {
     if (!signer) {
       toast.error("Connect wallet first");
       return;
     }
     const memo = document.getElementById("input-field-5-1").value || 'this is memo';
     const adminKey = document.getElementById("input-field-5-2").value;

     if (adminKey) {
       try {
         PrivateKey.fromStringED25519(adminKey);
       } catch (keyError) {
         toast.error("Please enter a valid admin private key.");
         return;
       }
     }
     // const fee = document.getElementById("input-field-5-3").value;
     // const tokenId = document.getElementById("input-field-5-4").value;
     // const royaltyAccount = document.getElementById("input-field-5-5").value;
 
     // if ((memo && !adminKey) || (!memo && adminKey)) {
     //   console.error("Both memo and adminKey must be provided together.");
     //   return;
     // }
 
     let createdTopicId;

     if (memo && adminKey) {
       createdTopicId = await createTopic({memo:memo, adminkey:adminKey});
     } 
     else if (adminKey) {
       createdTopicId = await createTopic({adminkey:adminKey});
     } 
     else if (memo) {
       createdTopicId = await createTopic({memo:memo});
     } 
     else {
       await createTopic();
     }
 
     console.log("createdTopicId is", createdTopicId);
 
 
     document.getElementById("input-field-5").value = createdTopicId;
     const markerTopic = document.getElementById("input-field-2-0");
     const polygonTopic = document.getElementById("input-field-3-0");
     markerTopic.value = createdTopicId;
     polygonTopic.value = createdTopicId;
     markerTopic.dispatchEvent(new Event("input", { bubbles: true }));
     polygonTopic.dispatchEvent(new Event("input", { bubbles: true }));
     } catch (error) {
     console.error("Error creating topic:", error);
   }
 });
 
 document.getElementById("generate-private-and-public-key").addEventListener("click", async () => {
   try {
     const { privateKey, publicKey } = await generatePrivateAndPublicKey();
 
     const privateKeyTextarea = document.getElementById("generated-private-key");
     const publicKeyTextarea = document.getElementById("generated-public-key");
 
     privateKeyTextarea.value = privateKey;
     publicKeyTextarea.value = publicKey;
 
     adjustTextareaHeight(privateKeyTextarea);
     adjustTextareaHeight(publicKeyTextarea);
     } catch (error) {
     console.error("Error creating topic:", error);
   }
 });
 
 async function loadCurrentMemo(topicInputId, boxId, fieldId) {
   const messagesContainer = document.getElementById(boxId);
   try {
     const userInput = document.getElementById(topicInputId).value.trim().toLowerCase();
     if (!userInput) {
       toast.error("Please enter a Topic ID or domain.");
       return;
     }
     const domainEntry = loadedDomains.find(entry => entry.domain === userInput);
     const topicId = (domainEntry && domainEntry.lastMessage)
       ? domainEntry.lastMessage.topic
       : userInput;

     messagesContainer.innerHTML = `
     <div style="display: flex; justify-content: left; align-items: left; padding-top: 1vh; padding-bottom: 1vh;">
       <div id="topicspinnerchat"></div>
       <span style="margin-left: 0.45vh;">loading memo from ${topicId}</span>
     </div>`;
     adjustTextareaHeight(messagesContainer);

     const topicInfo = await getTopicInfo(topicId);
     if (!topicInfo) {
       messagesContainer.textContent = "Invalid Topic ID";
       adjustTextareaHeight(messagesContainer);
       return;
     }
     const memo = topicInfo.memo || "";
     messagesContainer.textContent = memo || "No memo for this topic.";
     const memoField = document.getElementById(fieldId);
     memoField.value = memo;
     memoField.style.height = "";
     memoField.style.height = memoField.scrollHeight + "px";
     adjustTextareaHeight(messagesContainer);
   } catch (error) {
     console.error("Error loading memo:", error);
     messagesContainer.textContent = "Invalid Topic ID";
     adjustTextareaHeight(messagesContainer);
   }
 }

 document.getElementById("load-memo-for-topic").addEventListener("click", () => {
   loadCurrentMemo("input-field-topic-id", "loaded-memo-for-topic", "input-field-memo");
 });

 document.getElementById("load-memo-for-fee").addEventListener("click", () => {
   loadCurrentMemo("input-field-topic-id-fee", "loaded-memo-for-fee", "input-field-memo-fee");
 });

 function fillGrownField(fieldId, value) {
   const field = document.getElementById(fieldId);
   if (!field) return;
   field.value = value;
   field.style.height = "";
   field.style.height = field.scrollHeight + "px";
 }

 // Same load as memo: resolve the topic, show the current value, and drop it
 // into the field so it can be edited and sent again.
 async function loadTopicRecord(topicInputId, boxId, label) {
   const box = document.getElementById(boxId);
   try {
     const userInput = document.getElementById(topicInputId).value.trim().toLowerCase();
     if (!userInput) {
       toast.error("Please enter a Topic ID or domain.");
       return null;
     }
     const domainEntry = loadedDomains.find(entry => entry.domain === userInput);
     const topicId = (domainEntry && domainEntry.lastMessage)
       ? domainEntry.lastMessage.topic
       : userInput;

     const safeTopicId = String(topicId).replace(/[&<>"']/g, (ch) => ({
       '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
     }[ch]));
     box.innerHTML = `
     <div style="display: flex; justify-content: left; align-items: left; padding-top: 1vh; padding-bottom: 1vh;">
       <div id="topicspinnerchat"></div>
       <span style="margin-left: 0.45vh;">loading ${label} from ${safeTopicId}</span>
     </div>`;
     adjustTextareaHeight(box);

     const topicInfo = await getTopicInfo(topicId);
     if (!topicInfo) {
       box.textContent = "Invalid Topic ID";
       adjustTextareaHeight(box);
       return null;
     }
     const result = await getMessages(topicId, { force: true });
     const messages = result && Array.isArray(result.messages) ? result.messages : [];
     return { topicId: String(topicId).trim(), messages, topicAdmin: adminsFromMemo(topicInfo.memo), box };
   } catch (error) {
     console.error(`Error loading ${label}:`, error);
     box.textContent = "Invalid Topic ID";
     adjustTextareaHeight(box);
     return null;
   }
 }

 document.getElementById("load-bio-for-topic").addEventListener("click", async () => {
   const loaded = await loadTopicRecord("input-field-topic-id-bio", "loaded-bio-for-topic", "bio");
   if (!loaded) return;
   const bio = currentTopicBio(loaded.messages, loaded.topicAdmin);
   loaded.box.textContent = bio || "No bio for this topic.";
   adjustTextareaHeight(loaded.box);
   fillGrownField("topic-bio-input", bio);
   const counter = document.getElementById("char-counter-topic-bio");
   if (counter) counter.textContent = `${bio.length}/256`;
 });

 document.getElementById("load-name-for-topic").addEventListener("click", async () => {
   const loaded = await loadTopicRecord("input-field-topic-id-name", "loaded-name-for-topic", "name");
   if (!loaded) return;
   const name = currentTopicName(loaded.messages, loaded.topicAdmin);
   loaded.box.textContent = name || "No name for this topic.";
   adjustTextareaHeight(loaded.box);
   fillGrownField("input-field-topic-name", name);
 });

 // An admin's Current topics: a box per stacked topic to pin it (at most
 // STACK_MAX), and Save pins sends them to the topic that was loaded.
 let stackPinTopic = "";
 const stackPinSave = document.getElementById("stack-pin-save");

 function syncStackPins(box) {
   const ticks = [...box.querySelectorAll(".stack-pin-row > input")];
   const full = ticks.filter((tick) => tick.checked).length >= STACK_MAX;
   for (const tick of ticks) tick.disabled = full && !tick.checked;
 }

 function showStackPins(box, all, pinned) {
   box.textContent = "";
   for (const id of all) {
     const row = document.createElement("label");
     row.className = "stack-pin-row";
     const tick = document.createElement("input");
     tick.type = "checkbox";
     tick.value = id;
     tick.checked = pinned.includes(id);
     tick.addEventListener("change", () => syncStackPins(box));
     // A locked box lets the tap through to the row, which says why.
     row.addEventListener("click", (event) => {
       event.stopPropagation();
       if (tick.disabled && event.target !== tick) toast.info(`Up to ${STACK_MAX} pins`);
     });
     const text = document.createElement("span");
     text.textContent = id;
     row.append(tick, text);
     box.appendChild(row);
   }
   syncStackPins(box);
 }

 document.getElementById("load-stack-for-topic").addEventListener("click", async () => {
   stackPinTopic = "";
   if (stackPinSave) stackPinSave.hidden = true;
   const loaded = await loadTopicRecord("stack-topic-ids-topic", "loaded-stack-for-topic", "topics");
   if (!loaded) return;
   // The whole stack, newest adds first. A long id list stays in the box;
   // the add/remove field only receives a short one.
   const all = activeStack(loaded.messages, loaded.topicAdmin, loaded.topicId);
   loaded.box.textContent = all.length ? all.join("\n") : "No stacked topics.";
   if (all.length && connectedAccount && loaded.topicAdmin.includes(connectedAccount)) {
     showStackPins(loaded.box, all, currentPinnedStacks(loaded.messages, loaded.topicAdmin, loaded.topicId) || []);
     stackPinTopic = loaded.topicId;
     if (stackPinSave) stackPinSave.hidden = false;
   }
   adjustTextareaHeight(loaded.box);
   const fieldIds = all.length <= STACK_MAX ? all : [];
   fillGrownField("stack-topic-add-remove-topic", fieldIds.join(","));
 });

 if (stackPinSave) stackPinSave.addEventListener("click", async (event) => {
   event.stopPropagation();
   const box = document.getElementById("loaded-stack-for-topic");
   if (!stackPinTopic || !box || stackPinSave.disabled) return;
   const ids = [...box.querySelectorAll(".stack-pin-row > input:checked")].map((tick) => tick.value);
   stackPinSave.disabled = true;
   try {
     await sendPinStacksConfig(ids, stackPinTopic);
   } catch (error) {
     console.error("Error setting stack pins:", error);
     toast.error("Edit was not saved");
   } finally {
     stackPinSave.disabled = false;
   }
 });

 document.getElementById("load-xyz-for-topic").addEventListener("click", async () => {
   const loaded = await loadTopicRecord("input-field-topic-id-for-initial-xyz", "loaded-xyz-for-topic", "view");
   if (!loaded) return;
   const view = currentInitialXYZ(loaded.messages, loaded.topicAdmin);
   if (!view) {
     loaded.box.textContent = "No saved view for this topic.";
     fillGrownField("input-field-lng-lat-for-initial-xyz", "");
     fillGrownField("input-field-zoom-for-initial-xyz", "");
   } else {
     const coords = `${view.lng},${view.lat}`;
     loaded.box.textContent = `${coords} zoom ${view.zoom}`;
     fillGrownField("input-field-lng-lat-for-initial-xyz", coords);
     fillGrownField("input-field-zoom-for-initial-xyz", String(view.zoom));
   }
   adjustTextareaHeight(loaded.box);
 });

 document.getElementById("submit-button-Change_Memo").addEventListener("click", async () => {
   try {
     if (!signer) {
       toast.error("Connect wallet first");
       return;
     }
     let userInput = document.getElementById("input-field-topic-id").value.toLowerCase();
     let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
     let topicId;

     if (domainEntry && domainEntry.lastMessage) {
       topicId = domainEntry.lastMessage.topic;
       } else {
       topicId = userInput;
     }
     if (!topicId) {
       toast.error("Please enter a Topic ID or domain.");
       return;
     }
     const memo =document.getElementById("input-field-memo").value || '';
     let adminKey = document.getElementById("input-field-admin-key").value;

     if (adminKey) {
       try {
         PrivateKey.fromStringED25519(adminKey);
       } catch (keyError) {
         toast.error("Please enter a valid admin private key.");
         return;
       }
     }

     await updateTopic({topicId:topicId , memo:memo, adminKey:adminKey});

   } catch (error) {
   console.error("Error creating topic:", error);
   }
 });

 document.getElementById("submit-button-Change_Fee").addEventListener("click", async () => {
   try {
     if (!signer) {
       toast.error("Connect wallet first");
       return;
     }
     let userInput = document.getElementById("input-field-topic-id-fee").value.toLowerCase();
     let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
     let topicId;

     if (domainEntry && domainEntry.lastMessage) {
       topicId = domainEntry.lastMessage.topic;
     } else {
       topicId = userInput;
     }
     if (!topicId) {
       toast.error("Please enter a Topic ID or domain.");
       return;
     }
     const memo = document.getElementById("input-field-memo-fee").value || '';
     let adminKey = document.getElementById("input-field-admin-key-fee").value;
     const realfee = document.getElementById("input-field-fee").value;
     const tokenId = document.getElementById("input-field-fee-token").value;
     const royaltyAccount = document.getElementById("input-field-royal-acc").value;

     if (adminKey) {
       try {
         PrivateKey.fromStringED25519(adminKey);
       } catch (keyError) {
         toast.error("Please enter a valid admin private key.");
         return;
       }
     }
     if (!realfee || !tokenId || !royaltyAccount) {
       toast.error("Fee, Token ID, and Royalty Account must all be filled in.");
       return;
     }
     if (isNaN(Number(realfee))) {
       toast.error("Please enter a valid number for the fee.");
       return;
     }

     const fee = realfee * 1000000

     const customFees = [{
       denominatingTokenId: tokenId,
       amount: fee,
       collectorAccountId: royaltyAccount
     }];

     await updateTopic({topicId:topicId , memo:memo, adminKey:adminKey, customFees:customFees});

   } catch (error) {
   console.error("Error updating topic fee:", error);
   }
 });
 
 document.getElementById("button3").addEventListener("click", async () => {
 try {
   if (!signer) {
     toast.error("Connect wallet first");
     return;
   }
   let userInput = document.getElementById("input-field-topic-id-name").value.toLowerCase();
   const newName = document.getElementById("input-field-topic-name").value;

   if (!newName) {
     toast.error("Please enter a new name.");
     return;
   }

   let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
   let topicId;

   if (domainEntry && domainEntry.lastMessage) {
     topicId = domainEntry.lastMessage.topic;
   } else {
     topicId = userInput;
   }
   if (!topicId) {
     toast.error("Please enter a Topic ID or domain.");
     return;
   }
 
   const meesageobject = {
     changeName: newName
   };
 
   const meesage = JSON.stringify(meesageobject);
   toast.info("Confirm in wallet 👛");
   const reciept = await sendMessage(topicId, meesage);
 
 } catch (error) {
   console.error("Error setting rules:", error);
 }
 });
 
 document.getElementById("save-filters-from-users").addEventListener("click", async () => {
   try {
     if (!signer) {
       toast.error("Connect wallet first");
       return;
     }
     let userInput = document.getElementById("input-field").value;
     let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
     let topicId;

       if (domainEntry && domainEntry.lastMessage) {
       topicId = domainEntry.lastMessage.topic;
     } else {
       topicId = userInput;
     }
     if (!topicId) {
       toast.error("Please enter a Topic ID or domain.");
       return;
     }

     const loadColumnsFromUsers = document.getElementById("load-msgs-from-ids").value;
     if (!loadColumnsFromUsers) {
       toast.error("Please enter the account IDs to load.");
       return;
     }
     console.log("loadColumnsFromUsers", loadColumnsFromUsers);
     const meesageobject = {
       loadColumnsFromUsers: loadColumnsFromUsers
     };
     const meesage = JSON.stringify(meesageobject);
     toast.info("Confirm in wallet 👛");
     const reciept = await sendMessage(topicId, meesage);
   } catch (error) {
     console.error("Error loading filters from users:", error);
   }
 });
 
 document.getElementById("save-time-from-users-load-column").addEventListener("click", async () => {
   try {
     if (!signer) {
       toast.error("Connect wallet first");
       return;
     }
     let userInput = document.getElementById("input-field").value;
     let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
     let topicId;

       if (domainEntry && domainEntry.lastMessage) {
       topicId = domainEntry.lastMessage.topic;
     } else {
       topicId = userInput;
     }
     if (!topicId) {
       toast.error("Please enter a Topic ID or domain.");
       return;
     }
     const fromMmddyyyy = document.getElementById("from-mmddyyyy-users-load-column").value;
     const toMmddyyyy = document.getElementById("to-mmddyyyy-users-load-column").value;
     const fromHhmmss = document.getElementById("from-hhmmss-users-load-column").value;
     const toHhmmss = document.getElementById("to-hhmmss-users-load-column").value;
 
     const meesageobject = {
       saveTimeFromUsersLoadColumn: {
       fromMmddyyyy: fromMmddyyyy,
         toMmddyyyy: toMmddyyyy,
         fromHhmmss: fromHhmmss,
         toHhmmss: toHhmmss
       }
     };
     const meesage = JSON.stringify(meesageobject);
     toast.info("Confirm in wallet 👛");
     const reciept = await sendMessage(topicId, meesage);
   } catch (error) {
     console.error("Error loading filters from users:", error);
   }
 });
 
 document.getElementById("load-filters-from-users").addEventListener("click", async () => {
   try {
     const messages = allLoadedMessages[0];
     const userMessages = messages.messages.filter(message => message.payer === connectedAccount);
     let lastValidMessage = null;
     for (let i = userMessages.length - 1; i >= 0; i--) {
       if (userMessages[i] && userMessages[i].loadColumnsFromUsers) {
         lastValidMessage = userMessages[i];
         break; // Stop at the first valid message
       }
     }
     if (lastValidMessage) {
       document.getElementById("load-msgs-from-ids").value = lastValidMessage.loadColumnsFromUsers;
     } else {
       console.log("No valid user message found with loadMsgsFromIds");
     }
     console.log("messagesObject", messages);
   } catch (error) {
     console.error("Error loading filters from users:", error);
   }
 });
 
 document.getElementById("load-time-from-users-load-column").addEventListener("click", async () => {
   try {
     const messages = allLoadedMessages[0];
     const userMessages = messages.messages.filter(message => message.payer === connectedAccount);
     let lastValidMessage = null;
     for (let i = userMessages.length - 1; i >= 0; i--) {
       if (userMessages[i] && userMessages[i].saveTimeFromUsersLoadColumn) {
         lastValidMessage = userMessages[i];
         break; // Stop at the first valid message
       }
     }
     if (lastValidMessage) {
       document.getElementById("from-mmddyyyy-users-load-column").value = lastValidMessage.saveTimeFromUsersLoadColumn.fromMmddyyyy || '';
       document.getElementById("to-mmddyyyy-users-load-column").value = lastValidMessage.saveTimeFromUsersLoadColumn.toMmddyyyy || '';
       document.getElementById("from-hhmmss-users-load-column").value = lastValidMessage.saveTimeFromUsersLoadColumn.fromHhmmss || '000000';
       document.getElementById("to-hhmmss-users-load-column").value = lastValidMessage.saveTimeFromUsersLoadColumn.toHhmmss || '000000';
       refreshFilterTimeButtons();
     } else {
       console.log("No valid user message found with loadTimeFromUsersLoadColumn");
     }
   } catch (error) {
     console.error("Error loading time from users load column:", error);
   }
 });
 
 document.getElementById("save-blocks-from-users").addEventListener("click", async () => {
   try {
     if (!signer) {
       toast.error("Connect wallet first");
       return;
     }
     let userInput = document.getElementById("input-field").value;
     let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
     let topicId;

       if (domainEntry && domainEntry.lastMessage) {
       topicId = domainEntry.lastMessage.topic;
     } else {
       topicId = userInput;
     }
     if (!topicId) {
       toast.error("Please enter a Topic ID or domain.");
       return;
     }
     const loadColumnChatBlocks = document.getElementById("load-blocks-from-ids").value;
     if (!loadColumnChatBlocks) {
       toast.error("Please enter the account IDs to block.");
       return;
     }
       console.log("loadColumnChatBlocks", loadColumnChatBlocks);
     const meesageobject = {
       loadColumnChatBlocks: loadColumnChatBlocks
     };
     const meesage = JSON.stringify(meesageobject);
     toast.info("Confirm in wallet 👛");
     const reciept = await sendMessage(topicId, meesage);
   } catch (error) {
     console.error("Error loading filters from users:", error);
   }
 });
 
 document.getElementById("load-blocks-from-users").addEventListener("click", async () => {
   try {
     const messages = allLoadedMessages[0];
     const userMessages = messages.messages.filter(message => message.payer === connectedAccount);
     let lastValidMessage = null;
     for (let i = userMessages.length - 1; i >= 0; i--) {
       if (userMessages[i] && userMessages[i].loadColumnChatBlocks) {
         lastValidMessage = userMessages[i];
         break; // Stop at the first valid message
       }
     }
     if (lastValidMessage) {
       document.getElementById("load-blocks-from-ids").value = lastValidMessage.loadColumnChatBlocks;
     } else {
       console.log("No valid user message found with loadColumnChatBlocks");
     }
     console.log("messagesObject", messages);
   } catch (error) {
     console.error("Error loading filters from users:", error);
   }
 });
 
 document.getElementById("post-msg").addEventListener("click", async () => {
 try {
   if (!signer) {
     toast.error("Connect wallet first");
     return;
   }
   const newMessage = normalizeMessageNewlines(document.getElementById("user-write-message").value);
   if (chatImageBusy("topic")) {
     toast.error("Wait for the image to finish uploading");
     return;
   }
   const image = pendingChatImage("topic");

   if (!newMessage && !image) {
     toast.error("Please enter a message.");
     return;
   }

 let userInput = document.getElementById("topic-chat-topic-id").value.toLowerCase();
 let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
 let topicId;

 if (domainEntry && domainEntry.lastMessage) {
   topicId = domainEntry.lastMessage.topic;
 } else {
   topicId = userInput;
 }
 if (!topicId) {
   toast.error("Please enter a Topic ID or domain.");
   return;
 }
 
   const meesage = topicChatWire(newMessage, image);
   if (utf8ByteLength(meesage) > HCS_MESSAGE_MAX_BYTES) {
     toast.error(HCS_TOO_LONG);
     return;
   }
   if (utf8ByteLength(meesage) <= HCS_CHUNK_SIZE) toast.info("Confirm in wallet 👛");
   const reciept = await sendMessage(topicId, meesage);
   if (image) clearPendingChatImage("topic");
 
 } catch (error) {
   console.error("Error setting rules:", error);
 }
 });
 
 function utilityTopicId() {
   const userInput = document.getElementById("input-field-topic-id-for-utility").value.toLowerCase();
   const domainEntry = loadedDomains.find(entry => entry.domain === userInput);
   if (domainEntry && domainEntry.lastMessage) {
     return domainEntry.lastMessage.topic;
   }
   return userInput;
 }

 // Update topic's shared target, resolved the same way: a loaded domain's
 // topic, else the id as typed. App icon reads this one.
 function updateTopicTargetId() {
   const field = document.getElementById("update-topic-target");
   const userInput = field ? field.value.trim().toLowerCase() : "";
   const domainEntry = loadedDomains.find(entry => entry.domain === userInput);
   if (domainEntry && domainEntry.lastMessage) {
     return domainEntry.lastMessage.topic;
   }
   return userInput;
 }

 async function sendUtilityRules(rules, topicId = utilityTopicId()) {
   if (!signer) {
     toast.error("Connect wallet first");
     return false;
   }
   if (!topicId) {
     toast.error("Please enter a Topic ID or domain.");
     return false;
   }
   toast.info("Confirm in wallet 👛");
   const reciept = await sendMessage(topicId, JSON.stringify({ rules }));
   console.log("Reciept is", reciept);
   return true;
 }

 function appendStaticRule(container, text) {
   const line = document.createElement('div');
   line.style.userSelect = 'text';
   line.textContent = text;
   container.appendChild(line);
 }

 function appendRemovableRule(container, text, side, nftId, extraLines = []) {
   const row = document.createElement('div');
   row.className = 'topic-rule-row';
   row.dataset.side = side;
   const label = document.createElement('span');
   label.textContent = text;
   const button = document.createElement('button');
   button.type = 'button';
   button.className = 'topic-rule-remove';
   button.dataset.side = side;
   button.dataset.nftId = nftId;
   button.textContent = '×';
   button.setAttribute('aria-label', `Remove ${nftId}`);
   row.appendChild(label);
   row.appendChild(button);
   if (!extraLines.length) {
     container.appendChild(row);
     return;
   }
   const block = document.createElement('div');
   block.className = 'topic-rule-block';
   block.dataset.side = side;
   block.appendChild(row);
   for (const extra of extraLines) appendStaticRule(block, extra);
   container.appendChild(block);
 }

 function bindLoadedRuleRemove(container) {
   container.addEventListener('click', async (event) => {
     const button = event.target.closest('.topic-rule-remove');
     if (!button || !container.contains(button)) return;
     event.stopPropagation();
     const nftId = button.dataset.nftId;
     const side = button.dataset.side;
     const topicId = container.dataset.loadedTopicId;
     if (!nftId || !topicId) return;
     const rules = side === 'polygon'
       ? { forpolygon: { remove: true, polygonTopicId: nftId } }
       : { formarker: { remove: true, markerTopicId: nftId } };
     try {
       const sent = await sendUtilityRules(rules, topicId);
       if (!sent) return;
       const block = button.closest('.topic-rule-block') || button.closest('.topic-rule-row');
       if (block) block.remove();
       if (!container.querySelector(`.topic-rule-row[data-side="${side}"]`)) {
         appendStaticRule(container, side === 'polygon' ? 'Polygon NFT: none' : 'Marker NFT: none');
       }
       adjustTextareaHeight(container);
     } catch (error) {
       console.error('Error removing loaded rule:', error);
     }
   });
 }

 bindLoadedRuleRemove(document.getElementById('loaded-topic-rules-for-utility'));

 document.getElementById("submit-button-add-rules-for-markers").addEventListener("click", async () => {
   try {
     const markerTopicId = document.getElementById("input-field-topic-id-for-markers").value.trim();
     const messagesPerNftMarker = document.getElementById("input-field-messages-per-nft-for-markers").value.trim();
     if (!markerTopicId || !messagesPerNftMarker) {
       toast.error("Please fill in the Marker NFT and how many markers per NFT.");
       return;
     }
     if (!Number.isInteger(Number(messagesPerNftMarker))) {
       toast.error("Please enter a valid number for how many markers per NFT.");
       return;
     }
     await sendUtilityRules({
       formarker: {
         add: true,
         markerTopicId: markerTopicId,
         markerMessagesPerNft: messagesPerNftMarker
       }
     });
   } catch (error) {
     console.error("Error setting marker rules:", error);
   }
 });

 document.getElementById("submit-button-remove-rules-for-markers").addEventListener("click", async () => {
   try {
     const markerTopicId = document.getElementById("input-field-topic-id-for-markers").value.trim();
     if (!markerTopicId) {
       toast.error("Type the NFT ID of the marker rule to remove.");
       return;
     }
     await sendUtilityRules({
       formarker: { remove: true, markerTopicId: markerTopicId }
     });
   } catch (error) {
     console.error("Error removing marker rules:", error);
   }
 });

 document.getElementById("submit-button-add-rules-for-polygons").addEventListener("click", async () => {
   try {
     const polygonTopicId = document.getElementById("input-field-topic-id-for-polygons").value.trim();
     const messagesPerNftPolygon = document.getElementById("input-field-messages-per-nft-for-polygons").value.trim();
     const sizeForPolygons = document.getElementById("input-field-messages-size-for-polygons").value.trim();
     if (!polygonTopicId || !messagesPerNftPolygon || !sizeForPolygons) {
       toast.error("Please fill in the Polygon NFT, how many polygons per NFT, and the polygon size.");
       return;
     }
     if (!Number.isInteger(Number(messagesPerNftPolygon)) || isNaN(Number(sizeForPolygons))) {
       toast.error("Please enter valid numbers for how many polygons per NFT and the polygon size.");
       return;
     }
     await sendUtilityRules({
       forpolygon: {
         add: true,
         polygonTopicId: polygonTopicId,
         polygonMessagesPerNft: messagesPerNftPolygon,
         polygonSize: sizeForPolygons
       }
     });
   } catch (error) {
     console.error("Error setting polygon rules:", error);
   }
 });

 async function sendAutoplayConfig(tokenId) {
   if (!signer) {
     toast.error("Connect wallet first");
     return false;
   }
   const topicId = utilityTopicId();
   if (!topicId) {
     toast.error("Please enter a Topic ID or domain.");
     return false;
   }
   const message = autoplayConfigMessage(tokenId);
   if (!message) {
     toast.error("Enter a token ID like 0.0.x.");
     return false;
   }
   toast.info("Confirm in wallet 👛");
   await sendMessage(topicId, message);
   rememberTopicAutoplay(topicId, String(tokenId || "").trim());
   return true;
 }

 document.getElementById("submit-button-set-autoplay-nft").addEventListener("click", async () => {
   try {
     const tokenId = document.getElementById("input-field-autoplay-nft").value.trim();
     if (!autoplayConfigMessage(tokenId) || !tokenId) {
       toast.error("Enter a token ID like 0.0.x.");
       return;
     }
     const unique = await readUniqueNft(tokenId);
     if (!unique) {
       toast.error("That token is not a unique NFT.");
       return;
     }
     await sendAutoplayConfig(tokenId);
   } catch (error) {
     console.error("Error setting autoplay NFT:", error);
   }
 });

 document.getElementById("submit-button-clear-autoplay-nft").addEventListener("click", async () => {
   try {
     const sent = await sendAutoplayConfig("");
     if (!sent) return;
     const field = document.getElementById("input-field-autoplay-nft");
     if (field) field.value = "";
   } catch (error) {
     console.error("Error clearing autoplay NFT:", error);
   }
 });

 async function sendCommentPinConfig(tokens) {
   if (!signer) {
     toast.error("Connect wallet first");
     return false;
   }
   const topicId = utilityTopicId();
   if (!topicId) {
     toast.error("Please enter a Topic ID or domain.");
     return false;
   }
   const message = commentPinConfigMessage(tokens);
   if (!message) {
     toast.error("Enter collection ids like 0.0.123");
     return false;
   }
   const info = await getTopicInfo(topicId);
   const admins = adminsFromMemo(info.memo);
   if (!admins.includes(connectedAccount)) {
     toast.error("Only a topic admin can set this");
     return false;
   }
   toast.info("Confirm in wallet 👛");
   await sendMessage(topicId, message);
   storeTopicCommentPin(topicId, tokens);
   toast.success("Saved");
   return true;
 }

 // target: the topic the STACK panel loaded; without it, the utility field's.
 async function sendPinStacksConfig(ids, target) {
   if (!signer) {
     toast.error("Connect wallet first");
     return false;
   }
   const topicId = target || utilityTopicId();
   if (!topicId) {
     toast.error("Please enter a Topic ID or domain.");
     return false;
   }
   const message = pinStacksConfigMessage(ids);
   if (!message) {
     toast.error("Enter topic ids like 0.0.123");
     return false;
   }
   const info = await getTopicInfo(topicId);
   const admins = adminsFromMemo(info.memo);
   if (!admins.includes(connectedAccount)) {
     toast.error("Only a topic admin can set this");
     return false;
   }
   toast.info("Confirm in wallet 👛");
   await sendMessage(topicId, message);
   toast.success("Saved");
   return true;
 }

 const commentPinSave = document.getElementById("submit-button-comment-pin");
 if (commentPinSave) commentPinSave.addEventListener("click", async (event) => {
   event.stopPropagation();
   try {
     const field = document.getElementById("input-field-comment-pin");
     const parsed = parsePinInput(field ? field.value : "");
     if (parsed.invalid.length) {
       toast.error("Enter collection ids like 0.0.123");
       return;
     }
     if (parsed.tooMany) {
       toast.error("Up to 5 collections");
       return;
     }
     if (parsed.tokens.length) {
       const check = await validatePinTokens(parsed.tokens);
       if (!check.ok) {
         toast.error(`${check.token}: ${check.reason}`);
         return;
       }
     }
     await sendCommentPinConfig(parsed.tokens);
   } catch (error) {
     console.error("Error setting comment pin:", error);
     toast.error("Edit was not saved");
   }
 });

// The community's install icon. Upload goes through /api/upload (Turnstile,
// then the wallet grant), as a centre square, and the R2 link is the
// admin config's appIcon. Use profile picture writes an empty appIcon.
let appIconShown = "";
let appIconBusy = false;
// topicId → icon url. The last 20 previews; typing one again does not re-read it.
const appIconPreviewCache = new Map();
const APP_ICON_CACHE_MAX = 20;

function showAppIconPreview(src) {
  const img = document.getElementById("app-icon-preview-img");
  const fallback = document.getElementById("app-icon-preview-fallback");
  if (!img || !fallback) return;
  if (appIconShown.startsWith("blob:") && appIconShown !== src) URL.revokeObjectURL(appIconShown);
  appIconShown = src || "";
  if (src) {
    img.src = src;
    img.alt = "App icon";
    img.hidden = false;
    fallback.hidden = true;
  } else {
    img.removeAttribute("src");
    img.alt = "";
    img.hidden = true;
    fallback.hidden = false;
  }
}

function setAppIconBusy(on) {
  appIconBusy = on;
  const upload = document.getElementById("submit-button-upload-app-icon");
  const clear = document.getElementById("submit-button-clear-app-icon");
  if (upload) upload.disabled = on;
  if (clear) clear.disabled = on;
}

async function maySetAppIcon() {
  if (!signer) {
    toast.error("Connect wallet first");
    return false;
  }
  const topicId = updateTopicTargetId();
  if (!topicId) {
    toast.error("Please enter a Topic ID or domain.");
    return false;
  }
  const info = await getTopicInfo(topicId);
  const admins = adminsFromMemo(info && info.memo);
  if (!admins.length || !admins.includes(connectedAccount)) {
    toast.error("Only this topic's memo admins can set its app icon.");
    return false;
  }
  return true;
}

async function sendAppIcon(url) {
  if (!signer) {
    toast.error("Connect wallet first");
    return false;
  }
  const topicId = updateTopicTargetId();
  if (!topicId) {
    toast.error("Please enter a Topic ID or domain.");
    return false;
  }
  const raw = url == null ? "" : String(url).trim();
  if (raw && !isOwnR2Image(raw)) {
    toast.error("That image is not on this app's storage.");
    return false;
  }
  toast.info("Confirm in wallet 👛");
  await sendMessage(topicId, appIconConfigMessage(raw));
  appIconPreviewCache.delete(topicId);
  return true;
}

// The card shows the target topic's current icon: the read Load Topic
// Rules does (its messages, its memo admins, only our own R2 images).
// An empty or invalid target is Profile picture. A new topic shows
// Profile picture while it reads; the same topic keeps its picture. Only
// the newest read paints, and never over an upload in progress.
// Each topic's icon is remembered (20 at a time) so typing it again does
// not read the topic. The topic the map has open uses the messages already
// loaded. A successful set or clear drops that topic so the next look
// reads the new value.
let appIconTopic = "";
let appIconReadSeq = 0;

function loadedAppIconMessages(topicId) {
  if (mapTopic() !== topicId || !Array.isArray(allLoadedMessages)) return null;
  for (let index = allLoadedMessages.length - 1; index >= 0; index -= 1) {
    const entry = allLoadedMessages[index];
    if (!entry || String(entry.topicId || "") !== topicId) continue;
    const unique = entry.uniqueMessages;
    if (unique && Array.isArray(unique.messages)) return unique.messages;
    if (Array.isArray(entry.messages)) return entry.messages;
  }
  return null;
}

function rememberAppIconPreview(topicId, icon) {
  if (appIconPreviewCache.has(topicId)) appIconPreviewCache.delete(topicId);
  appIconPreviewCache.set(topicId, icon || "");
  while (appIconPreviewCache.size > APP_ICON_CACHE_MAX) {
    appIconPreviewCache.delete(appIconPreviewCache.keys().next().value);
  }
}

async function previewAppIconForTarget() {
  const topicId = updateTopicTargetId();
  const seq = ++appIconReadSeq;
  if (!isTopicId(topicId)) {
    appIconTopic = "";
    if (!appIconBusy) showAppIconPreview("");
    return;
  }
  if (topicId !== appIconTopic && !appIconBusy) showAppIconPreview("");
  appIconTopic = topicId;
  let icon = "";
  try {
    if (appIconPreviewCache.has(topicId)) {
      icon = appIconPreviewCache.get(topicId);
      rememberAppIconPreview(topicId, icon);
    } else {
      const loaded = loadedAppIconMessages(topicId);
      const response = loaded ? { messages: loaded } : await getMessages(topicId);
      const info = await getTopicInfo(topicId);
      icon = currentAppIcon(response && response.messages, adminsFromMemo(info && info.memo), (url) => isOwnR2Image(url));
      if (seq === appIconReadSeq) rememberAppIconPreview(topicId, icon);
    }
  } catch (error) {
    console.error("Error loading app icon:", error);
    icon = "";
  }
  if (seq !== appIconReadSeq || appIconBusy) return;
  showAppIconPreview(icon);
}

// Opening Update topic fills the target (prefillUpdateTopicTarget sends
// change), and typing or clearing it reads again.
const previewAppIconSoon = debounce(previewAppIconForTarget, 350);
{
  const target = document.getElementById("update-topic-target");
  if (target) {
    target.addEventListener("input", previewAppIconSoon);
    target.addEventListener("change", previewAppIconSoon);
  }
}

document.getElementById("submit-button-upload-app-icon").addEventListener("click", () => {
  if (appIconBusy) return;
  document.getElementById("app-icon-file").click();
});

document.getElementById("app-icon-file").addEventListener("change", async () => {
  const input = document.getElementById("app-icon-file");
  const file = input.files && input.files[0];
  input.value = "";
  if (!file || appIconBusy) return;
  if (!isAppIconFile(file)) {
    toast.error("Use a JPG, PNG or WebP image.");
    return;
  }
  const previous = appIconShown.startsWith("blob:") ? "" : appIconShown;
  const uploadBtn = document.getElementById("submit-button-upload-app-icon");
  try {
    setAppIconBusy(true);
    try {
      if (!(await maySetAppIcon())) return;
    } catch (error) {
      console.error("Error checking app icon admins:", error);
      toast.error("Couldn't check this topic's admins. Try again.");
      return;
    }
    if (uploadBtn) uploadBtn.textContent = "Uploading…";
    const square = await squareCenterFile(file);
    showAppIconPreview(URL.createObjectURL(square));
    const url = await uploadPostImage(square, {
      anchor: document.getElementById("app-icon-field"),
      role: "app-icon",
      onProgress(ratio) {
        if (uploadBtn) uploadBtn.textContent = `Uploading ${Math.round(ratio * 100)}%`;
      },
    });
    const sent = await sendAppIcon(url);
    showAppIconPreview(sent ? url : previous);
  } catch (error) {
    console.error("Error setting app icon:", error);
    showAppIconPreview(previous);
    toast.error(uploadFace(error));
  } finally {
    if (uploadBtn) uploadBtn.textContent = "Upload image";
    setAppIconBusy(false);
  }
});

document.getElementById("submit-button-clear-app-icon").addEventListener("click", async () => {
  if (appIconBusy) return;
  setAppIconBusy(true);
  try {
    try {
      if (!(await maySetAppIcon())) return;
    } catch (error) {
      console.error("Error checking app icon admins:", error);
      toast.error("Couldn't check this topic's admins. Try again.");
      return;
    }
    const sent = await sendAppIcon("");
    if (sent) showAppIconPreview("");
  } catch (error) {
    console.error("Error clearing app icon:", error);
  } finally {
    setAppIconBusy(false);
  }
});

 document.getElementById("submit-button-remove-rules-for-polygons").addEventListener("click", async () => {
   try {
     const polygonTopicId = document.getElementById("input-field-topic-id-for-polygons").value.trim();
     if (!polygonTopicId) {
       toast.error("Type the NFT ID of the polygon rule to remove.");
       return;
     }
     await sendUtilityRules({
       forpolygon: { remove: true, polygonTopicId: polygonTopicId }
     });
   } catch (error) {
     console.error("Error removing polygon rules:", error);
   }
 });

document.getElementById("load-topic-rules-for-utility").addEventListener("click", async () => {
  try {
    let userInput = document.getElementById("input-field-topic-id-for-utility").value.trim().toLowerCase();
    if (!userInput) {
      toast.error("Please enter a Topic ID or domain.");
      return;
    }
    let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
    let topicId;

    if (domainEntry && domainEntry.lastMessage) {
    topicId = domainEntry.lastMessage.topic;
    } else {
    topicId = userInput;
    }

    const messagesContainer = document.getElementById('loaded-topic-rules-for-utility');
    messagesContainer.innerHTML = '';
    const topicSpinnerChat = `
    <div style="display: flex; justify-content: left; align-items: left; padding-top: 1vh; padding-bottom: 1vh;">
    <div id="topicspinnerchat"></div>
    <span style="margin-left: 0.45vh;">loading messages from ${topicId}</span>
    </div>`;
    messagesContainer.innerHTML = topicSpinnerChat;
    adjustTextareaHeight(messagesContainer);


    const response = await getMessages(topicId);
    const topicInfo = await getTopicInfo(topicId);
    const topicAdmin = [];
    const memo = topicInfo.memo;
    let hasRules = false;

    // Split the memo by commas
    const parts = memo.split(',');

    // Iterate over each part
    parts.forEach(part => {
    // Check if the part starts with "0.0."
    if (part.startsWith("0.0.")) {
      // Add it to the topicAdmin array
      topicAdmin.push(part);
      hasRules = true;
    }
    });

    const messages = response.messages; // Extract messages

    const loadedNFTsForModel = [];
    const loadedNFTScaleForModel = [];
    const loadedNFTsForTopicChat = [];


    for (let index = 0; index < messages.length; index++) {
      const message = messages[index];
      try {
        let parsedMessage = message;
        if (typeof message === 'string') {
          parsedMessage = JSON.parse(message);
        }
        if (parsedMessage.addTopicNFT && (topicAdmin.length === 0 || topicAdmin.includes(message.payer))) {
          const nfts = parsedMessage.addTopicNFT.split(',').map(nft => nft.trim());
          nfts.forEach(nft => {
            if (!loadedNFTsForModel.includes(nft)) {
              loadedNFTsForModel.push(nft);
            }
          });
        }

        if (parsedMessage.removeTopicNFT && (topicAdmin.length === 0 || topicAdmin.includes(message.payer))) {
          const nft = parsedMessage.removeTopicNFT.trim();
          const index = loadedNFTsForModel.indexOf(nft);
          if (index !== -1) {
            loadedNFTsForModel.splice(index, 1);
          }
        }

        if (parsedMessage.addScale && (topicAdmin.length === 0 || topicAdmin.includes(message.payer))) {
          const { NFT, scale } = parsedMessage.addScale;
          loadedNFTScaleForModel.push({ NFT, scale });
        }

        if (parsedMessage.removeScale && (topicAdmin.length === 0 || topicAdmin.includes(message.payer))) {
          const { NFT } = parsedMessage.removeScale;
          const index = loadedNFTScaleForModel.findIndex(item => item.NFT === NFT);
          if (index !== -1) {
            loadedNFTScaleForModel.splice(index, 1); // Remove the item if it exists
          } else {
            console.log(`NFT: ${NFT} not found in addScale list`);
          }
        }

        if (parsedMessage.addTopicChatNFT && (topicAdmin.length === 0 || topicAdmin.includes(message.payer))) {
          const nfts = parsedMessage.addTopicChatNFT.split(',').map(nft => nft.trim());
          nfts.forEach(nft => {
            if (!loadedNFTsForTopicChat.includes(nft)) {
              loadedNFTsForTopicChat.push(nft);
            }
          });
        }

        if (parsedMessage.removeTopicChatNFT && (topicAdmin.length === 0 || topicAdmin.includes(message.payer))) {
          const nft = parsedMessage.removeTopicChatNFT.trim();
          const index = loadedNFTsForTopicChat.indexOf(nft);
          if (index !== -1) {
            loadedNFTsForTopicChat.splice(index, 1);
          }
        }
      }
      catch (messageError) {
      console.error(`Error processing message ${index}:`, messageError);
      }
    }

    const { markers, polygons } = stackedTopicRules(messages, topicAdmin);
    const autoplayNft = currentAutoplayNft(messages, topicAdmin);
    const appIcon = currentAppIcon(messages, adminsFromMemo(memo), (url) => isOwnR2Image(url));
    messagesContainer.innerHTML = '';
    messagesContainer.dataset.loadedTopicId = topicId;
    const autoplayField = document.getElementById("input-field-autoplay-nft");
    if (autoplayField) autoplayField.value = autoplayNft;
    const commentPinNfts = currentCommentPinNfts(messages, topicAdmin);
    const pinField = document.getElementById("input-field-comment-pin");
    if (pinField) {
      pinField.value = Array.isArray(commentPinNfts) ? commentPinNfts.join(", ") : "";
      pinField.dispatchEvent(new Event("input", { bubbles: true }));
    }
    storeTopicCommentPin(topicId, commentPinNfts);
    showAppIconPreview(appIcon);

    if (loadedNFTsForModel.length > 0) {
      appendStaticRule(messagesContainer, `NFTs for model: ${loadedNFTsForModel.join(', ')}`);
    }
    if (loadedNFTScaleForModel.length > 0) {
      appendStaticRule(messagesContainer, `Scales for model: ${loadedNFTScaleForModel.map(item => `${item.NFT} = ${item.scale}`).join(', ')}`);
    }
    if (loadedNFTsForTopicChat.length > 0) {
      appendStaticRule(messagesContainer, `NFTs for topic chat: ${loadedNFTsForTopicChat.join(', ')}`);
    }
    if (markers.length === 0) {
      appendStaticRule(messagesContainer, 'Marker NFT: none');
    }
    for (const marker of markers) {
      if (marker.open) {
        appendRemovableRule(messagesContainer, 'Marker NFT: anyone can post', 'marker', marker.id);
      } else {
        appendRemovableRule(messagesContainer, `Marker NFT: ${marker.markerTopicId} (${marker.markerMessagesPerNft} per NFT)`, 'marker', marker.markerTopicId);
      }
    }
    appendStaticRule(messagesContainer, autoplayNft
      ? `Autoplay polygon videos: ${autoplayNft}`
      : 'Autoplay polygon videos: none');
    appendStaticRule(messagesContainer, Array.isArray(commentPinNfts) && commentPinNfts.length
      ? `Pin top comments: ${commentPinNfts.join(', ')}`
      : 'Pin top comments: none');
    appendStaticRule(messagesContainer, appIcon
      ? 'App icon: custom image'
      : 'App icon: profile picture');
    if (polygons.length === 0) {
      appendStaticRule(messagesContainer, 'Polygon NFT: none');
    }
    for (const polygon of polygons) {
      if (polygon.open) {
        appendRemovableRule(messagesContainer, 'Polygon NFT: anyone can post', 'polygon', polygon.id);
        continue;
      }
      const polygonSize = polygon.polygonSize;
      const maxLongitudeSize = 360 / polygonSize;
      const maxLatitudeSize = 180 / polygonSize;
      appendRemovableRule(
        messagesContainer,
        `Polygon NFT: ${polygon.polygonTopicId} (${polygon.polygonMessagesPerNft} per NFT, size ${polygonSize})`,
        'polygon',
        polygon.polygonTopicId,
        [
          `360/${polygonSize} = ${maxLongitudeSize} for longitude`,
          `180/${polygonSize} = ${maxLatitudeSize} for latitude`,
        ]
      );
    }

    adjustTextareaHeight(messagesContainer);

  } catch (error) {
    console.error("Error creating topic:", error);
    const messagesContainer = document.getElementById('loaded-topic-rules-for-utility');
    const invalidTopicIdMessage = `<span style="padding-top: 1vh;">Invalid Topic ID</span>`;
    messagesContainer.innerHTML = invalidTopicIdMessage;
    adjustTextareaHeight(messagesContainer);
  }
});
 
 document.getElementById("button5").addEventListener("click", async () => {
             try {
               if (!signer) {
                 toast.error("Connect wallet first");
                 return;
               }
               const topicId = '0.0.9606779';
               const topic = document.getElementById("domain-topic-id").value;
               const domain = document.getElementById("domain-name-input").value.toLowerCase();

               if (!topic || !domain) {
                 toast.error("Please fill in both the Topic ID and the Domain.");
                 return;
               }
 
 
               const meesageobject = {
                 topic : topic,
                 domain : domain
               };
 
               const meesage = JSON.stringify(meesageobject);

               toast.info("Confirm in wallet 👛");
               const reciept = await sendMessage(topicId, meesage);
               console.log("Reciept is", reciept);
 
             } catch (error) {
               console.error("Error setting rules:", error);
             }
 });
 
 document.getElementById("submit-button-add-scale-for-model").addEventListener("click", async () => {
             try {
               if (!signer) {
                 toast.error("Connect wallet first");
                 return;
               }
               let userInput = document.getElementById("input-field-topic-id-for-utility").value.toLowerCase();
               let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
               let topicId;

               if (domainEntry && domainEntry.lastMessage) {
                 topicId = domainEntry.lastMessage.topic;
               } else {
                 topicId = userInput;
               }
               if (!topicId) {
                 toast.error("Please enter a Topic ID or domain.");
                 return;
               }
               const stackTopicAddTopicNFT = document.getElementById("input-field-add-remove-NFT-for-model").value;
               const stackTopicAddScale = document.getElementById("input-field-add-remove-scale-for-model").value;

               if (!stackTopicAddTopicNFT || !stackTopicAddScale) {
                 toast.error("Please fill in both the NFT ID and the Scale.");
                 return;
               }
               if (isNaN(Number(stackTopicAddScale))) {
                 toast.error("Please enter a valid number for the Scale.");
                 return;
               }
 
 
               const meesageobject = {
                     addScale:{
                       NFT: stackTopicAddTopicNFT,
                       scale: stackTopicAddScale
                     }
               };
 
               const meesage = JSON.stringify(meesageobject);

               toast.info("Confirm in wallet 👛");
               const reciept = await sendMessage(topicId, meesage);
               console.log("Reciept is", reciept);
 
             } catch (error) {
               console.error("Error setting rules:", error);
             }
 });
 
 document.getElementById("submit-button-remove-scale-for-model").addEventListener("click", async () => {
             try {
               if (!signer) {
                 toast.error("Connect wallet first");
                 return;
               }
               let userInput = document.getElementById("input-field-topic-id-for-utility").value.toLowerCase();
               let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
               let topicId;

               if (domainEntry && domainEntry.lastMessage) {
                 topicId = domainEntry.lastMessage.topic;
               } else {
                 topicId = userInput;
               }
               if (!topicId) {
                 toast.error("Please enter a Topic ID or domain.");
                 return;
               }
               const stackTopicRemoveTopicNFT = document.getElementById("input-field-add-remove-NFT-for-model").value;

               if (!stackTopicRemoveTopicNFT) {
                 toast.error("Please enter the NFT ID.");
                 return;
               }
 
               const meesageobject = {
                       removeScale:{
                         NFT: stackTopicRemoveTopicNFT
                       }
               };
 
               const meesage = JSON.stringify(meesageobject);

               toast.info("Confirm in wallet 👛");
               const reciept = await sendMessage(topicId, meesage);
               console.log("Reciept is", reciept);
 
             } catch (error) {
               console.error("Error setting rules:", error);
             }
 });
 
 document.getElementById("submit-button-add-NFT-for-model").addEventListener("click", async () => {
             try {
               if (!signer) {
                 toast.error("Connect wallet first");
                 return;
               }
                 let userInput = document.getElementById("input-field-topic-id-for-utility").value.toLowerCase();
               let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
               let topicId;

               if (domainEntry && domainEntry.lastMessage) {
                 topicId = domainEntry.lastMessage.topic;
               } else {
                 topicId = userInput;
               }
               if (!topicId) {
                 toast.error("Please enter a Topic ID or domain.");
                 return;
               }
               const stackTopicAddTopicNFT = document.getElementById("input-field-add-remove-NFT-for-model").value;

               if (!stackTopicAddTopicNFT) {
                 toast.error("Please enter the NFT ID.");
                 return;
               }
 
 
               const meesageobject = {
                     addTopicNFT: stackTopicAddTopicNFT
               };
 
               const meesage = JSON.stringify(meesageobject);

               toast.info("Confirm in wallet 👛");
               const reciept = await sendMessage(topicId, meesage);
               console.log("Reciept is", reciept);
 
             } catch (error) {
               console.error("Error setting rules:", error);
             }
 });
           
 document.getElementById("submit-button-remove-NFT-for-model").addEventListener("click", async () => {
             try {
               if (!signer) {
                 toast.error("Connect wallet first");
                 return;
               }
               let userInput = document.getElementById("input-field-topic-id-for-utility").value.toLowerCase();
               let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
               let topicId;

               if (domainEntry && domainEntry.lastMessage) {
                 topicId = domainEntry.lastMessage.topic;
               } else {
                 topicId = userInput;
               }
               if (!topicId) {
                 toast.error("Please enter a Topic ID or domain.");
                 return;
               }
               const stackTopicRemoveTopicNFT = document.getElementById("input-field-add-remove-NFT-for-model").value;

               if (!stackTopicRemoveTopicNFT) {
                 toast.error("Please enter the NFT ID.");
                 return;
               }
 
 
               const meesageobject = {
                   removeTopicNFT: stackTopicRemoveTopicNFT
               };
 
               const meesage = JSON.stringify(meesageobject);

               toast.info("Confirm in wallet 👛");
               const reciept = await sendMessage(topicId, meesage);
               console.log("Reciept is", reciept);
 
             } catch (error) {
               console.error("Error setting rules:", error);
             }
 });
 
 document.getElementById("submit-button-add-topic-chat").addEventListener("click", async () => {
             try {
               if (!signer) {
                 toast.error("Connect wallet first");
                 return;
               }
               let userInput = document.getElementById("input-field-topic-id-for-utility").value.toLowerCase();
               let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
               let topicId;

               if (domainEntry && domainEntry.lastMessage) {
                 topicId = domainEntry.lastMessage.topic;
               } else {
                 topicId = userInput;
               }
               if (!topicId) {
                 toast.error("Please enter a Topic ID or domain.");
                 return;
               }
               const stackTopicAddTopicNFT = document.getElementById("input-field-add-remove-topic-chat").value;

               if (!stackTopicAddTopicNFT) {
                 toast.error("Please enter the Topic Chat NFT ID.");
                 return;
               }
 
 
               const meesageobject = {
                     addTopicChatNFT: stackTopicAddTopicNFT
               };
 
               const meesage = JSON.stringify(meesageobject);

               toast.info("Confirm in wallet 👛");
               const reciept = await sendMessage(topicId, meesage);
               console.log("Reciept is", reciept);
 
             } catch (error) {
               console.error("Error setting rules:", error);
             }
 });
 
 document.getElementById("submit-button-remove-topic-chat").addEventListener("click", async () => {
             try {
               if (!signer) {
                 toast.error("Connect wallet first");
                 return;
               }
               let userInput = document.getElementById("input-field-topic-id-for-utility").value.toLowerCase();
               let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
               let topicId;

               if (domainEntry && domainEntry.lastMessage) {
                 topicId = domainEntry.lastMessage.topic;
               } else {
                 topicId = userInput;
               }
               if (!topicId) {
                 toast.error("Please enter a Topic ID or domain.");
                 return;
               }
               const stackTopicRemoveTopicNFT = document.getElementById("input-field-add-remove-topic-chat").value;

               if (!stackTopicRemoveTopicNFT) {
                 toast.error("Please enter the Topic Chat NFT ID.");
                 return;
               }
 
 
               const meesageobject = {
                   removeTopicChatNFT: stackTopicRemoveTopicNFT
               };
 
               const meesage = JSON.stringify(meesageobject);

               toast.info("Confirm in wallet 👛");
               const reciept = await sendMessage(topicId, meesage);
               console.log("Reciept is", reciept);
 
             } catch (error) {
               console.error("Error setting rules:", error);
             }
 });
 
 document.getElementById("add-topic-id").addEventListener("click", async () => {
             try {
               if (!signer) {
                 toast.error("Connect wallet first");
                 return;
               }
               let userInput = document.getElementById("stack-topic-ids-topic").value.toLowerCase();
               let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
               let topicId;

               if (domainEntry && domainEntry.lastMessage) {
                 topicId = domainEntry.lastMessage.topic;
               } else {
                 topicId = userInput;
               }
               if (!topicId) {
                 toast.error("Please enter a Topic ID or domain.");
                 return;
               }
               // Clean ids only (loadcurrenttopic.js), never the topic itself.
               const stackTopicAddTopic = cleanTopicIds(document.getElementById("stack-topic-add-remove-topic").value, String(topicId).trim());

               if (!stackTopicAddTopic.length) {
                 toast.error("Please enter the Topic ID to add.");
                 return;
               }

               const meesage = addTopicMessage(stackTopicAddTopic);

               toast.info("Confirm in wallet 👛");
               const reciept = await sendMessage(topicId, meesage);
               console.log("Reciept is", reciept);
 
             } catch (error) {
               console.error("Error setting rules:", error);
             }
 });
 
 document.getElementById("remove-topic-id").addEventListener("click", async () => {
             try {
               if (!signer) {
                 toast.error("Connect wallet first");
                 return;
               }
               let userInput = document.getElementById("stack-topic-ids-topic").value.toLowerCase();
     let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
     let topicId;

     if (domainEntry && domainEntry.lastMessage) {
       topicId = domainEntry.lastMessage.topic;
     } else {
       topicId = userInput;
     }
     if (!topicId) {
       toast.error("Please enter a Topic ID or domain.");
       return;
     }
               const stackTopicRemoveTopic = cleanTopicIds(document.getElementById("stack-topic-add-remove-topic").value, String(topicId).trim());

               if (!stackTopicRemoveTopic.length) {
                 toast.error("Please enter the Topic ID to remove.");
                 return;
               }

               const meesage = removeTopicMessage(stackTopicRemoveTopic);

               toast.info("Confirm in wallet 👛");
               const reciept = await sendMessage(topicId, meesage);
               console.log("Reciept is", reciept);
 
             } catch (error) {
               console.error("Error setting rules:", error);
             }
 });
 
const GATED_ATTACH_FAILED = "The post is up. The locked file did not attach.";
const GATED_DRAFT_INVALID = "The locked file isn't valid. The post was not sent.";

async function attachGatedDraft(kind, topicId, receipt, body, startedSec, anchor) {
  const draft = readGatedDraft(kind);
  if (!draft || !draft.file) return;
  const postTs = await waitPostConsensusTs({
    topicId,
    receipt,
    payer: connectedAccount,
    body,
    startedSec,
  });
  if (!postTs) throw new Error("gated");
  const sealed = await sealGatedFile({ file: draft.file, topicId, postTs, anchor });
  const size = sealed && typeof sealed.size === "number" ? sealed.size : 0;
  if (!sealed || typeof sealed.url !== "string" || typeof sealed.sha256 !== "string" || typeof sealed.header !== "string" || typeof sealed.mime !== "string" || !Number.isSafeInteger(size) || size < 1) {
    throw new Error("gated");
  }
  const second = JSON.stringify({
    gated: {
      post: postTs,
      url: sealed.url,
      sha256: sealed.sha256,
      header: sealed.header,
      size,
      mime: sealed.mime,
    },
  });
  if (utf8ByteLength(second) > HCS_CHUNK_SIZE) throw new Error("gated");
  toast.info("Confirm in wallet 👛");
  await sendMessage(topicId, second);
  clearGatedDraft(kind);
}

// Retry lock: the same post and file again. It never sends a new post.
async function retryGatedAttach(stash) {
  setGatedDraft(stash.kind, stash.draft);
  try {
    await attachGatedDraft(stash.kind, stash.topicId, stash.receipt, stash.body, stash.startedSec, stash.anchor);
  } catch (err) {
    clearGatedDraft(stash.kind);
    toast.error(GATED_ATTACH_FAILED);
    throw err;
  }
}

// The post is up but its file did not attach. The file waits for Retry
// lock only, so the next post of this kind starts Public.
function keepFailedAttach(kind, stash) {
  clearGatedDraft(kind);
  setGatedLock(kind, null);
  keepGatedRetry(kind, { kind, ...stash }, retryGatedAttach);
}

document.getElementById("submit-button-Create_Marker").addEventListener("click", async () => {
     try {
       if (!signer) {
         toast.error("Connect wallet first");
         return;
       }
       if (draftPending("marker")) {
         toast.error(POST_IMAGES_BUSY);
         return;
       }
       let userInput = document.getElementById("input-field-2-0").value.toLowerCase();
       let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
       let topicId;
 
       if (domainEntry && domainEntry.lastMessage) {
         topicId = domainEntry.lastMessage.topic;
       } else {
         topicId = userInput;
       }
       const title = document.getElementById("input-field-2-1").value.replace(/\r?\n/g, "").slice(0, 20);
       const imageurl = document.getElementById("input-field-image-marker").value;
       const coverimage = document.getElementById("input-field-coverimage-marker").value;
       const cleanUrl = imageurl.replace(/\?network=mainnet$/, "");
       const cleanCoverimage = coverimage.replace(/\?network=mainnet$/, "");
       const msg = normalizeMessageNewlines(document.getElementById("input-field-2-2").value);
       const cord = document.getElementById("input-field-2-3").value;

       if (!topicId || !cord) {
             toast.error("Please fill in Topic ID and Coordinates.");
             return;
           }

       const gated = gatedSubmit("marker");
       if (!gated.ok) {
         toast.error(GATED_DRAFT_INVALID);
         return;
       }

       // Up to 4 pictures (postimages.js). With no picked cover, the dot
       // wears the first picture.
       const images = postImageArray("marker", cleanUrl);
       const cover = await postCover("marker", cleanCoverimage, document.getElementById("submit-button-Create_Marker"));
       const messageObj = {marker: {data: {title: title, image: images, coverimage: [cover], msg: msg, cord: cord }}};
       const gate = gated.gate;
       if (gate) messageObj.marker.data.gate = gate;
       const message = JSON.stringify(messageObj);
       if (utf8ByteLength(message) > HCS_MESSAGE_MAX_BYTES) {
         toast.error(HCS_TOO_LONG);
         return;
       }

       if (utf8ByteLength(message) <= HCS_CHUNK_SIZE) toast.info("Confirm in wallet 👛");
       const startedSec = Math.floor(Date.now() / 1000) - 5;
       const receipt = await sendMessage(
         topicId,
         message
       );
       console.log('Receipt:', receipt);
       dropGatedRetry("marker");
       reportMarker(topicId, cord, title, cleanUrl, msg, connectedAccount);
       const gatedDraft = gate ? readGatedDraft("marker") : null;
       if (gate) {
         try {
           await attachGatedDraft("marker", topicId, receipt, message, startedSec, document.getElementById("submit-button-Create_Marker"));
         } catch {
           toast.error(GATED_ATTACH_FAILED);
         }
       }
       if (gatedDraft && readGatedDraft("marker")) {
         keepFailedAttach("marker", { topicId, receipt, body: message, startedSec, draft: gatedDraft, anchor: document.getElementById("submit-button-Create_Marker") });
       }
     } catch (error) {
       console.error('Error submitting message:', error);
     }
 });

 document.getElementById("submit-button-Create_encrypted-Marker").addEventListener("click", async () => {
  try {
    if (!signer) {
      toast.error("Connect wallet first");
      return;
    }
    if (draftPending("marker")) {
      toast.error(POST_IMAGES_BUSY);
      return;
    }
    let userInput = document.getElementById("input-field-2-0").value.toLowerCase();
    let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
    let topicId;
    let PublicKey;


    if (domainEntry && domainEntry.lastMessage) {
      topicId = domainEntry.lastMessage.topic;
    } else {
      topicId = userInput;
    }
    if (!topicId) {
      toast.error("Please enter a Topic ID or domain.");
      return;
    }

    
    const topicAdmin = [];
    try {
      const topicInfo = await getTopicInfo(topicId);
      const memo = topicInfo.memo || "";
      const parts = memo.split(',');
      parts.forEach(part => {
        if (part.trim().startsWith("0.0.")) {
          topicAdmin.push(part.trim());
        }
      });
    } catch (error) {
      console.error("Error getting topic info:", error);
      return;
    }

    const result = await getMessages(topicId);

    const messages = result.messages;

    try {
        for (let index = messages.length - 1; index >= 0; index--) {
          const message = messages[index];
          let parsedMessage = typeof message === 'string' ? JSON.parse(message) : message;

          if (parsedMessage.publicKey && (topicAdmin.length === 0 || topicAdmin.includes(message.payer))) {
            PublicKey = parsePublicKey(parsedMessage.publicKey);
            break;
          }
        
      }
    } catch (error) {
      console.error("Error getting public key:", error);
      return;
    }
    if (!PublicKey) {
      toast.error("No public key found for this topic. The admin must pin one first.");
      return;
    }

    const title = document.getElementById("input-field-2-1").value.replace(/\r?\n/g, "").slice(0, 20);
    const imageurl = document.getElementById("input-field-image-marker").value;
    const coverimage = document.getElementById("input-field-coverimage-marker").value;
    const cleanUrl = imageurl.replace(/\?network=mainnet$/, "");
    const cleanCoverimage = coverimage.replace(/\?network=mainnet$/, "");
    const msg = normalizeMessageNewlines(document.getElementById("input-field-2-2").value);
    const cord = document.getElementById("input-field-2-3").value;

    if (!topicId || !cord) {
          toast.error("Please fill in Topic ID and Coordinates.");
          return;
        }

    const images = postImageArray("marker", cleanUrl);
    const cover = await postCover("marker", cleanCoverimage, document.getElementById("submit-button-Create_encrypted-Marker"));
    const messageObj = {marker: {data: {title: title, image: images, coverimage: [cover], msg: msg, cord: cord }}};
    const messageStringify = JSON.stringify(messageObj);
    if (utf8ByteLength(messageStringify) > HCS_MESSAGE_MAX_BYTES) {
      toast.error(HCS_TOO_LONG);
      return;
    }

    const encryptedMessage = await encryptMessage(messageStringify, PublicKey);

    const message = JSON.stringify(encryptedMessage);
    if (utf8ByteLength(message) > HCS_MESSAGE_MAX_BYTES) {
      toast.error(HCS_TOO_LONG);
      return;
    }

    if (utf8ByteLength(message) <= HCS_CHUNK_SIZE) toast.info("Confirm in wallet 👛");
    const receipt = await sendMessage(topicId,message);
    console.log('Receipt:', receipt);
  } catch (error) {
    console.error('Error submitting message:', error);
  }
});

document.getElementById("submit-button-Create_pq-Marker").addEventListener("click", async () => {
  try {
    if (!signer) {
      toast.error("Connect wallet first");
      return;
    }
    if (draftPending("marker")) {
      toast.error(POST_IMAGES_BUSY);
      return;
    }
    let userInput = document.getElementById("input-field-2-0").value.toLowerCase();
    let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
    let topicId;
    let PublicKey;


    if (domainEntry && domainEntry.lastMessage) {
      topicId = domainEntry.lastMessage.topic;
    } else {
      topicId = userInput;
    }
    if (!topicId) {
      toast.error("Please enter a Topic ID or domain.");
      return;
    }

    
    const topicAdmin = [];
    try {
      const topicInfo = await getTopicInfo(topicId);
      const memo = topicInfo.memo || "";
      const parts = memo.split(',');
      parts.forEach(part => {
        if (part.trim().startsWith("0.0.")) {
          topicAdmin.push(part.trim());
        }
      });
    } catch (error) {
      console.error("Error getting topic info:", error);
      toast.error("Could not load the topic — not sent");
      return;
    }

    const result = await getMessages(topicId);

    const messages = result.messages;

    try {
        for (let index = messages.length - 1; index >= 0; index--) {
          const message = messages[index];
          let parsedMessage = typeof message === 'string' ? JSON.parse(message) : message;

          if (parsedMessage.publicKey && (topicAdmin.length === 0 || topicAdmin.includes(message.payer))) {
            PublicKey = parsePublicKey(parsedMessage.publicKey);
            break;
          }
        
      }
    } catch (error) {
      console.error("Error getting public key:", error);
      toast.error("Could not check the topic key — not sent");
      return;
    }
    if (!PublicKey) {
      toast.error("No public key found for this topic. The admin must pin one first.");
      return;
    }
    const mlkemPub = findMlkemPin(messages, topicAdmin, PublicKey);
    if (!mlkemPub) {
      toast.error("This topic has not enabled post-quantum yet. The admin can enable it with Set Password.");
      return;
    }

    const title = document.getElementById("input-field-2-1").value.replace(/\r?\n/g, "").slice(0, 20);
    const imageurl = document.getElementById("input-field-image-marker").value;
    const coverimage = document.getElementById("input-field-coverimage-marker").value;
    const cleanUrl = imageurl.replace(/\?network=mainnet$/, "");
    const cleanCoverimage = coverimage.replace(/\?network=mainnet$/, "");
    const msg = normalizeMessageNewlines(document.getElementById("input-field-2-2").value);
    const cord = document.getElementById("input-field-2-3").value;

    if (!topicId || !cord) {
          toast.error("Please fill in Topic ID and Coordinates.");
          return;
        }

    const images = postImageArray("marker", cleanUrl);
    const cover = await postCover("marker", cleanCoverimage, document.getElementById("submit-button-Create_pq-Marker"));
    const messageObj = {marker: {data: {title: title, image: images, coverimage: [cover], msg: msg, cord: cord }}};
    const messageStringify = JSON.stringify(messageObj);
    if (utf8ByteLength(messageStringify) > HCS_MESSAGE_MAX_BYTES) {
      toast.error(HCS_TOO_LONG);
      return;
    }

    const encryptedMessage = await encryptMessagePq(messageStringify, PublicKey, mlkemPub);

    const message = JSON.stringify(encryptedMessage);
    if (utf8ByteLength(message) > HCS_MESSAGE_MAX_BYTES) {
      toast.error(HCS_TOO_LONG);
      return;
    }

    if (utf8ByteLength(message) <= HCS_CHUNK_SIZE) toast.info("Confirm in wallet 👛");
    const receipt = await sendMessage(topicId,message);
    console.log('Receipt:', receipt);
  } catch (error) {
    console.error('Error submitting message:', error);
    toast.error("Post-quantum post not sent");
  }
});


 
 document.getElementById("submit-button-Create_Polygon").addEventListener("click", async () => {
     try {
       if (!signer) {
         toast.error("Connect wallet first");
         return;
       }
       if (draftPending("polygon")) {
         toast.error(POST_IMAGES_BUSY);
         return;
       }
       let userInput = document.getElementById("input-field-3-0").value.toLowerCase();
       let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
       let topicId;
 
       if (domainEntry && domainEntry.lastMessage) {
         topicId = domainEntry.lastMessage.topic;
       } else {
         topicId = userInput;
       }
       const title = document.getElementById("input-field-3-1").value.replace(/\r?\n/g, "").slice(0, 20);
       const msg = normalizeMessageNewlines(document.getElementById("input-field-3-2").value);
       const imageurl = document.getElementById("input-field-image-polygon").value;
       const coverimage = document.getElementById("input-field-coverimage-polygon").value;
       const cord1 = document.getElementById("input-field-3-3").value; // TOP LEFT
       const cord3 = document.getElementById("input-field-3-5").value; // BOTTOM RIGHT
       const cleanUrl = imageurl.replace(/\?network=mainnet$/, "");
       const cleanCoverimage = coverimage.replace(/\?network=mainnet$/, "");
 
       if (!topicId || !cord1 || !cord3) {
             toast.error("Please fill in Topic ID and Coordinates.");
             return; // Stop the submission if any field is empty
           }
 
       // Validate and format the coordinates input
       const Cords = {
         cord1 : cord1.split(',').map(Number), // Convert to array of numbers
         cord3 : cord3.split(',').map(Number),
       };
 
       const formattedCord = [
         Cords.cord1,
         [Cords.cord1[0],Cords.cord3[1]],
         Cords.cord3,
         [Cords.cord3[0],Cords.cord1[1]]
       ];
 
       // Ensure all coordinates are valid numbers
       const isValid = formattedCord.every(cord =>
         Array.isArray(cord) &&
         cord.length === 2 &&
         cord.every(num => !isNaN(num) && isFinite(num))
       );
 
       if (!isValid) {
         toast.error("Please enter valid coordinates in the format number,number for all four corners.");
         return;
       }

       const gated = gatedSubmit("polygon");
       if (!gated.ok) {
         toast.error(GATED_DRAFT_INVALID);
         return;
       }
 
       // Create the desired coordinate string without additional array wrapping
       const cordString = formattedCord.map(cord => `[${cord.join(',')}]`).join(', '); // Join the valid coordinates

       // Up to 4 pictures. With no picked cover, the fill is the first one.
       const images = postImageArray("polygon", cleanUrl);
       const cover = await postCover("polygon", cleanCoverimage, document.getElementById("submit-button-Create_Polygon"));
       const messageObj = {
         polygon: {
           data: {
             title: title,
             image: images,
             coverimage: [cover],
             msg: msg,
             cord: cordString
           }
         }
       };
       const gate = gated.gate;
       if (gate) messageObj.polygon.data.gate = gate;
       const message = JSON.stringify(messageObj);
       if (utf8ByteLength(message) > HCS_MESSAGE_MAX_BYTES) {
         toast.error(HCS_TOO_LONG);
         return;
       }
 
       if (utf8ByteLength(message) <= HCS_CHUNK_SIZE) toast.info("Confirm in wallet 👛");
       const startedSec = Math.floor(Date.now() / 1000) - 5;
       const receipt = await sendMessage(
         topicId,
         message
       );
       console.log('Receipt:', receipt);
       dropGatedRetry("polygon");
       const gatedDraft = gate ? readGatedDraft("polygon") : null;
       if (gate) {
         try {
           await attachGatedDraft("polygon", topicId, receipt, message, startedSec, document.getElementById("submit-button-Create_Polygon"));
         } catch {
           toast.error(GATED_ATTACH_FAILED);
         }
       }
       if (gatedDraft && readGatedDraft("polygon")) {
         keepFailedAttach("polygon", { topicId, receipt, body: message, startedSec, draft: gatedDraft, anchor: document.getElementById("submit-button-Create_Polygon") });
       }

     } catch (error) {
       console.error('Error submitting message:', error);
     }
 });

  document.getElementById("submit-button-Create_encrypted-Polygon").addEventListener("click", async () => {
  try {
    if (!signer) {
      toast.error("Connect wallet first");
      return;
    }
    if (draftPending("polygon")) {
      toast.error(POST_IMAGES_BUSY);
      return;
    }
    let userInput = document.getElementById("input-field-3-0").value.toLowerCase();
    let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
    let topicId;
    let PublicKey;


    if (domainEntry && domainEntry.lastMessage) {
      topicId = domainEntry.lastMessage.topic;
    } else {
      topicId = userInput;
    }
    if (!topicId) {
      toast.error("Please enter a Topic ID or domain.");
      return;
    }

    
    const topicAdmin = [];
    try {
      const topicInfo = await getTopicInfo(topicId);
      const memo = topicInfo.memo || "";
      const parts = memo.split(',');
      parts.forEach(part => {
        if (part.trim().startsWith("0.0.")) {
          topicAdmin.push(part.trim());
        }
      });
    } catch (error) {
      console.error("Error getting topic info:", error);
      return;
    }

    const result = await getMessages(topicId);

    const messages = result.messages;

    try {
        for (let index = messages.length - 1; index >= 0; index--) {
          const message = messages[index];
          let parsedMessage = typeof message === 'string' ? JSON.parse(message) : message;

          if (parsedMessage.publicKey && (topicAdmin.length === 0 || topicAdmin.includes(message.payer))) {
            PublicKey = parsePublicKey(parsedMessage.publicKey);
            break;
          }
        
      }
    } catch (error) {
      console.error("Error getting public key:", error);
      return;
    }
    if (!PublicKey) {
      toast.error("No public key found for this topic. The admin must pin one first.");
      return;
    }

    const title = document.getElementById("input-field-3-1").value.replace(/\r?\n/g, "").slice(0, 20);
    const msg = normalizeMessageNewlines(document.getElementById("input-field-3-2").value);
    const imageurl = document.getElementById("input-field-image-polygon").value;
    const coverimage = document.getElementById("input-field-coverimage-polygon").value;
    const cord1 = document.getElementById("input-field-3-3").value; // TOP LEFT
    const cord3 = document.getElementById("input-field-3-5").value; // BOTTOM RIGHT
    const cleanUrl = imageurl.replace(/\?network=mainnet$/, "");
    const cleanCoverimage = coverimage.replace(/\?network=mainnet$/, "");

    if (!topicId || !cord1 || !cord3) {
          toast.error("Please fill in Topic ID and Coordinates.");
          return; // Stop the submission if any field is empty
        }

    // Validate and format the coordinates input
    const Cords = {
      cord1 : cord1.split(',').map(Number), // Convert to array of numbers
      cord3 : cord3.split(',').map(Number),
    };

    const formattedCord = [
      Cords.cord1,
      [Cords.cord1[0],Cords.cord3[1]],
      Cords.cord3,
      [Cords.cord3[0],Cords.cord1[1]]
    ];

    // Ensure all coordinates are valid numbers
    const isValid = formattedCord.every(cord =>
      Array.isArray(cord) &&
      cord.length === 2 &&
      cord.every(num => !isNaN(num) && isFinite(num))
    );

    if (!isValid) {
      toast.error("Please enter valid coordinates in the format number,number for all four corners.");
      return;
    }

    // Create the desired coordinate string without additional array wrapping
    const cordString = formattedCord.map(cord => `[${cord.join(',')}]`).join(', '); // Join the valid coordinates

    const images = postImageArray("polygon", cleanUrl);
    const cover = await postCover("polygon", cleanCoverimage, document.getElementById("submit-button-Create_encrypted-Polygon"));
    const messageObj = {
      polygon: {
        data: {
          title: title,
          image: images,
          coverimage: [cover],
          msg: msg,
          cord: cordString
        }
      }
    };

    const messageStringify = JSON.stringify(messageObj);
    if (utf8ByteLength(messageStringify) > HCS_MESSAGE_MAX_BYTES) {
      toast.error(HCS_TOO_LONG);
      return;
    }

    const encryptedMessage = await encryptMessage(messageStringify, PublicKey);

    const message = JSON.stringify(encryptedMessage);
    if (utf8ByteLength(message) > HCS_MESSAGE_MAX_BYTES) {
      toast.error(HCS_TOO_LONG);
      return;
    }

    if (utf8ByteLength(message) <= HCS_CHUNK_SIZE) toast.info("Confirm in wallet 👛");
    const receipt = await sendMessage(topicId,message);
    console.log('Receipt:', receipt);
  } catch (error) {
    console.error('Error submitting message:', error);
  }
});

document.getElementById("submit-button-Create_pq-Polygon").addEventListener("click", async () => {
  try {
    if (!signer) {
      toast.error("Connect wallet first");
      return;
    }
    if (draftPending("polygon")) {
      toast.error(POST_IMAGES_BUSY);
      return;
    }
    let userInput = document.getElementById("input-field-3-0").value.toLowerCase();
    let domainEntry = loadedDomains.find(entry => entry.domain === userInput);
    let topicId;
    let PublicKey;


    if (domainEntry && domainEntry.lastMessage) {
      topicId = domainEntry.lastMessage.topic;
    } else {
      topicId = userInput;
    }
    if (!topicId) {
      toast.error("Please enter a Topic ID or domain.");
      return;
    }

    
    const topicAdmin = [];
    try {
      const topicInfo = await getTopicInfo(topicId);
      const memo = topicInfo.memo || "";
      const parts = memo.split(',');
      parts.forEach(part => {
        if (part.trim().startsWith("0.0.")) {
          topicAdmin.push(part.trim());
        }
      });
    } catch (error) {
      console.error("Error getting topic info:", error);
      toast.error("Could not load the topic — not sent");
      return;
    }

    const result = await getMessages(topicId);

    const messages = result.messages;

    try {
        for (let index = messages.length - 1; index >= 0; index--) {
          const message = messages[index];
          let parsedMessage = typeof message === 'string' ? JSON.parse(message) : message;

          if (parsedMessage.publicKey && (topicAdmin.length === 0 || topicAdmin.includes(message.payer))) {
            PublicKey = parsePublicKey(parsedMessage.publicKey);
            break;
          }
        
      }
    } catch (error) {
      console.error("Error getting public key:", error);
      toast.error("Could not check the topic key — not sent");
      return;
    }
    if (!PublicKey) {
      toast.error("No public key found for this topic. The admin must pin one first.");
      return;
    }
    const mlkemPub = findMlkemPin(messages, topicAdmin, PublicKey);
    if (!mlkemPub) {
      toast.error("This topic has not enabled post-quantum yet. The admin can enable it with Set Password.");
      return;
    }

    const title = document.getElementById("input-field-3-1").value.replace(/\r?\n/g, "").slice(0, 20);
    const msg = normalizeMessageNewlines(document.getElementById("input-field-3-2").value);
    const imageurl = document.getElementById("input-field-image-polygon").value;
    const coverimage = document.getElementById("input-field-coverimage-polygon").value;
    const cord1 = document.getElementById("input-field-3-3").value; // TOP LEFT
    const cord3 = document.getElementById("input-field-3-5").value; // BOTTOM RIGHT
    const cleanUrl = imageurl.replace(/\?network=mainnet$/, "");
    const cleanCoverimage = coverimage.replace(/\?network=mainnet$/, "");

    if (!topicId || !cord1 || !cord3) {
          toast.error("Please fill in Topic ID and Coordinates.");
          return; // Stop the submission if any field is empty
        }

    // Validate and format the coordinates input
    const Cords = {
      cord1 : cord1.split(',').map(Number), // Convert to array of numbers
      cord3 : cord3.split(',').map(Number),
    };

    const formattedCord = [
      Cords.cord1,
      [Cords.cord1[0],Cords.cord3[1]],
      Cords.cord3,
      [Cords.cord3[0],Cords.cord1[1]]
    ];

    // Ensure all coordinates are valid numbers
    const isValid = formattedCord.every(cord =>
      Array.isArray(cord) &&
      cord.length === 2 &&
      cord.every(num => !isNaN(num) && isFinite(num))
    );

    if (!isValid) {
      toast.error("Please enter valid coordinates in the format number,number for all four corners.");
      return;
    }

    // Create the desired coordinate string without additional array wrapping
    const cordString = formattedCord.map(cord => `[${cord.join(',')}]`).join(', '); // Join the valid coordinates

    const images = postImageArray("polygon", cleanUrl);
    const cover = await postCover("polygon", cleanCoverimage, document.getElementById("submit-button-Create_pq-Polygon"));
    const messageObj = {
      polygon: {
        data: {
          title: title,
          image: images,
          coverimage: [cover],
          msg: msg,
          cord: cordString
        }
      }
    };

    const messageStringify = JSON.stringify(messageObj);
    if (utf8ByteLength(messageStringify) > HCS_MESSAGE_MAX_BYTES) {
      toast.error(HCS_TOO_LONG);
      return;
    }

    const encryptedMessage = await encryptMessagePq(messageStringify, PublicKey, mlkemPub);

    const message = JSON.stringify(encryptedMessage);
    if (utf8ByteLength(message) > HCS_MESSAGE_MAX_BYTES) {
      toast.error(HCS_TOO_LONG);
      return;
    }

    if (utf8ByteLength(message) <= HCS_CHUNK_SIZE) toast.info("Confirm in wallet 👛");
    const receipt = await sendMessage(topicId,message);
    console.log('Receipt:', receipt);
  } catch (error) {
    console.error('Error submitting message:', error);
    toast.error("Post-quantum post not sent");
  }
});
 
 document.getElementById("button1").addEventListener("click", async (event) => {
         event.stopPropagation();
         const inputValue = document.getElementById("input-field-profile-picture").value;

         if (!signer) {
           toast.error("Connect wallet first");
           return;
         }
         if (!inputValue) {
           toast.error("Upload an image first.");
           return;
         }
         if (!isValidUrl(inputValue)) {
           toast.error("Please enter a valid URL.");
           return;
         }

         try {
           const topicId = "0.0.9609881";
           const cleanUrl = inputValue.replace(/\?network=mainnet$/, "");
 
           const messageData = {
             data: {
               urls: [cleanUrl],
             },
           };
           const message = JSON.stringify(messageData);
 
           toast.info("Confirm in wallet 👛");
           const receipt = await sendMessage(
             topicId,
             message
           );
           console.log("Profile picture updated successfully:", receipt);
           showOwnProfile(connectedAccount, { profilePic: cleanUrl });
 
           debounce(loadAllData(), 10000);
 
         } catch (error) {
           console.error("Error updating profile picture:", error);
           // Removed alert
         }
 });
 
 document.getElementById("button2").addEventListener("click", async (event) => {
   event.stopPropagation();
   const inputValue = document.getElementById("edit-profile-username-input").value;

   if (!signer) {
     toast.error("Connect wallet first");
     return;
   }
   if (!inputValue) {
     toast.error("Please enter a username.");
     return;
   }
   // Check if inputValue has less than 20 characters
   if (inputValue.length >= 20) {
     toast.error("Please enter a username with less than 20 characters.");
     return;
   }
 
   try {
     const topicId = "0.0.9609904";
 
     const messageData = {
       data: {
         username: inputValue,
       },
     };
     const message = JSON.stringify(messageData);
 
     toast.info("Confirm in wallet 👛");
     const receipt = await sendMessage(topicId, message);
     console.log("Username updated successfully:", receipt);
     showOwnProfile(connectedAccount, { username: inputValue });
 
     const usernameField = document.getElementById("edit-profile-username-input");
     usernameField.value = "";
     usernameField.dispatchEvent(new Event("input"));
 
     debounce(loadAllData(), 10000);
 
   } catch (error) {
     console.error("Error updating username:", error);
   }
 });
 
 document.getElementById("button_for_click_url").addEventListener("click", async (event) => {
         event.stopPropagation();
         const inputValue = document.getElementById("edit-profile-click2link-input").value;

         if (!signer) {
           toast.error("Connect wallet first");
           return;
         }
         if (!inputValue) {
           toast.error("Please enter a URL.");
           return;
         }
         if (!isValidUrl(inputValue)) {
           toast.error("Please enter a valid URL.");
           return;
         }

         try {
           const topicId = "0.0.9752486";
           const cleanUrl = inputValue.replace(/\?network=mainnet$/, "");
 
           const messageData = {
             data: {
               click2url: [cleanUrl],
             },
           };
           const message = JSON.stringify(messageData);
 
           toast.info("Confirm in wallet 👛");
           const receipt = await sendMessage(
             topicId,
             message
           );
           console.log("Profile CLICK2URL updated successfully:", receipt);
           showOwnProfile(connectedAccount, { click2url: cleanUrl });
 
           const linkField = document.getElementById("edit-profile-click2link-input");
          linkField.value = "";
          linkField.dispatchEvent(new Event("input"));
 
           debounce(loadAllData(), 10000);
 
         } catch (error) {
           console.error("Error updating profile CLICK2URL:", error);
           // Removed alert
         }
 });
 
 document.getElementById("button_for_bio").addEventListener("click", async (event) => {
   event.stopPropagation();
   const inputValue = document.getElementById("Edit_Profile-bio").value;
   if (!signer) {
     toast.error("Connect wallet first");
     return;
   }
   if (!inputValue) {
     toast.error("Please enter your bio.");
     return;
   }
   if (inputValue.length > 256) {
     toast.error("Please enter a bio with 256 characters or less.");
     return;
   }
   try {
     const topicId = "0.0.9759201";
     const messageData = {
       data: {
         topic_bio: [inputValue],
       },
     };
     const message = JSON.stringify(messageData);
     toast.info("Confirm in wallet 👛");
     const receipt = await sendMessage(
       topicId,
       message
     );
     console.log("Profile topic_bio updated successfully:", receipt);
     showOwnProfile(connectedAccount, { bio: inputValue });
     const bioField = document.getElementById("Edit_Profile-bio");
    bioField.value = "";
    bioField.dispatchEvent(new Event("input"));

     debounce(loadAllData(), 10000);

   } catch (error) {
     console.error("Error updating profile topic_bio:", error);
   }
 });

async function swapTokenAllowed(tokenId) {
  let res;
  try {
    res = await fetch(`${BACKEND_URL}/api/swap/token/${encodeURIComponent(tokenId)}`);
  } catch {
    toast.error("Could not check this token. Try again.");
    return false;
  }
  const data = await res.json().catch(() => null);
  if (res.status === 404) {
    toast.error("That token was not found on Hedera.");
    return false;
  }
  if (res.status === 429) {
    toast.error("Too many token checks. Try again in a minute.");
    return false;
  }
  if (!res.ok || !data || data.pool !== true) {
    if (res.ok && data && data.pool === false) {
      const symbol = typeof data.symbol === "string" ? data.symbol.trim() : "";
      toast.error(symbol
        ? `No SaucerSwap pool pairs ${symbol} with HBAR.`
        : "No SaucerSwap pool pairs this token with HBAR.");
    } else {
      toast.error("Could not check this token. Try again.");
    }
    return false;
  }
  return true;
}

function showAssocWarning(text) {
  const note = document.getElementById("edit-profile-swap-assoc");
  if (!note) return;
  note.textContent = text || "";
  note.hidden = !text;
}

function feeDraft() {
  const enabled = document.getElementById("edit-profile-swap-enabled");
  const feeField = document.getElementById("edit-profile-swap-fee");
  if (!enabled || enabled.getAttribute("aria-pressed") !== "true") return 0;
  const feeText = feeField ? feeField.value.trim() : "";
  if (!/^\d+$/.test(feeText)) return 0;
  const n = Number(feeText);
  return n > 0 && n <= 500 ? n : 0;
}

let assocGen = 0;

function tokenDraft() {
  const token = document.getElementById("edit-profile-swap-token");
  return bareAccount(token ? token.value : "");
}

const MIRROR_ORIGIN = "https://mainnet.mirrornode.hedera.com";

async function associatedTokenCount(listPath, slots) {
  let url = MIRROR_ORIGIN + listPath;
  let count = 0;
  for (let page = 0; page < 20; page += 1) {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !Array.isArray(data.tokens)) return null;
    count += data.tokens.length;
    if (count >= slots) return count;
    const next = data.links && typeof data.links.next === "string" ? data.links.next : "";
    if (!next) return count;
    url = next.startsWith("http") ? next : MIRROR_ORIGIN + next;
  }
  return null;
}

async function refreshSwapAssociation() {
  const gen = ++assocGen;
  const fee = feeDraft();
  const tokenId = tokenDraft();
  if (!(fee > 0) || !tokenId) {
    if (gen === assocGen) showAssocWarning("");
    return "";
  }
  const account = bareAccount(connectedAccount);
  const paths = account ? associationMirrorPaths(account, tokenId) : null;
  if (!paths) {
    if (gen === assocGen) showAssocWarning("");
    return "";
  }
  let text = "";
  try {
    const [accountRes, tokenRes] = await Promise.all([
      fetch(MIRROR_ORIGIN + paths.account, { signal: AbortSignal.timeout(4000) }),
      fetch(MIRROR_ORIGIN + paths.token, { signal: AbortSignal.timeout(4000) }),
    ]);
    const accountData = await accountRes.json().catch(() => null);
    const tokenData = await tokenRes.json().catch(() => null);
    const max = accountRes.ok && accountData && Object.prototype.hasOwnProperty.call(accountData, "max_automatic_token_associations")
      ? accountData.max_automatic_token_associations
      : null;
    const associated = tokenRes.ok && tokenData && Array.isArray(tokenData.tokens)
      ? tokenData.tokens.length > 0
      : null;
    let count = null;
    const slots = typeof max === "string" && /^\d+$/.test(max.trim()) ? Number(max.trim()) : max;
    if (associated === false && Number.isInteger(slots) && slots > 0) {
      count = await associatedTokenCount(paths.list, slots);
    }
    if (gen !== assocGen) return "";
    text = associationCutWarning({ max, associated, count });
  } catch {
    text = "";
  }
  if (gen !== assocGen) return "";
  showAssocWarning(text);
  return text;
}

const scheduleSwapAssociation = debounce(() => {
  refreshSwapAssociation();
}, 400);

function showProfileSwap() {
  const btn = document.getElementById("edit-profile-swap-enabled");
  const token = document.getElementById("edit-profile-swap-token");
  const fee = document.getElementById("edit-profile-swap-fee");
  if (!btn || !token || !fee) return;
  const saved = connectedAccount && profileSwaps[connectedAccount];
  const on = !!(saved && saved.enabled);
  btn.setAttribute("aria-pressed", on ? "true" : "false");
  btn.textContent = on ? "Swap on" : "Swap off";
  token.value = saved && saved.tokenId ? saved.tokenId : "";
  fee.value = saved ? String(saved.feeBps) : "";
  refreshSwapAssociation();
}

document.getElementById("show-swap-from-edit-profile").addEventListener("click", () => {
  showProfileSwap();
});

document.getElementById("edit-profile-swap-enabled").addEventListener("click", (event) => {
  event.stopPropagation();
  const on = event.currentTarget.getAttribute("aria-pressed") !== "true";
  event.currentTarget.setAttribute("aria-pressed", on ? "true" : "false");
  event.currentTarget.textContent = on ? "Swap on" : "Swap off";
  refreshSwapAssociation();
});

document.getElementById("edit-profile-swap-fee").addEventListener("input", () => {
  scheduleSwapAssociation();
});

document.getElementById("edit-profile-swap-token").addEventListener("input", () => {
  scheduleSwapAssociation();
});

document.addEventListener("wallet-account-changed", () => {
  const box = document.getElementById("edit-profile-swap");
  if (!box || box.style.display === "none") return;
  refreshSwapAssociation();
});

document.getElementById("button_for_swap").addEventListener("click", async (event) => {
  event.stopPropagation();
  const tokenField = document.getElementById("edit-profile-swap-token");
  const feeField = document.getElementById("edit-profile-swap-fee");
  const enabled = document.getElementById("edit-profile-swap-enabled").getAttribute("aria-pressed") === "true";
  const feeText = feeField.value.trim();
  const parsed = swapProfileAction({
    swap: {
      enabled,
      tokenId: tokenField.value.trim(),
      feeBps: feeText === "" ? 0 : feeText,
    },
  });
  if (!parsed || parsed.error === "fee") {
    toast.error("Fee is 0 to 500 bps (0–5%).");
    return;
  }
  if (parsed.error) {
    toast.error("Token id looks like 0.0.123.");
    return;
  }
  if (parsed.enabled) {
    const allowed = await swapTokenAllowed(parsed.tokenId);
    if (!allowed) return;
  }
  if (parsed.enabled && parsed.feeBps > 0) {
    const warning = await refreshSwapAssociation();
    if (warning) toast.info(warning);
  }
  if (!signer) {
    toast.error("Connect wallet first");
    return;
  }
  try {
    const topicId = "0.0.9759201";
    const swap = { enabled: parsed.enabled, tokenId: parsed.tokenId, feeBps: parsed.feeBps };
    const message = JSON.stringify({ data: { swap } });
    toast.info("Confirm in wallet 👛");
    const receipt = await sendMessage(topicId, message);
    console.log("Profile swap updated successfully:", receipt);
    showOwnProfile(connectedAccount, { swap });
    showProfileSwap();
    debounce(loadAllData(), 10000);
  } catch (error) {
    console.error("Error updating profile swap:", error);
  }
});

// The whole bio-topic message, as the wallet signs it: 18 KB like a post.
function swapBioBytes(text) {
  return utf8ByteLength(swapBioMessage(text));
}

function paintSwapBioCount(field) {
  const count = document.getElementById("swap-bio-count");
  if (!count || !field) return;
  const usage = formatHcsUsage(swapBioBytes(field.value));
  count.textContent = usage.text;
  count.classList.toggle("hcs-warn", usage.warn);
  count.classList.toggle("hcs-over", usage.over);
}

function showProfileSwapBio() {
  const field = document.getElementById("edit-profile-swap-bio-input");
  if (!field) return;
  const me = bareAccount(connectedAccount) || connectedAccount;
  const saved = me && profileSwapBios[me];
  field.value = typeof saved === "string" ? saved : "";
  paintSwapBioCount(field);
  // Grows with its text like the BIO field. Next frame: the card may still be hidden here.
  requestAnimationFrame(() => adjustTextareaHeight(field));
}

document.getElementById("show-swap-bio-from-edit-profile").addEventListener("click", () => {
  showProfileSwapBio();
});

{
  const field = document.getElementById("edit-profile-swap-bio-input");
  // Typing stops at 18 KB, like every message box with this counter.
  capMessageField(field, () => swapBioBytes(field.value));
  field.addEventListener("input", () => {
    paintSwapBioCount(field);
    adjustTextareaHeight(field);
  });
}

document.getElementById("button_for_swap_bio").addEventListener("click", async (event) => {
  event.stopPropagation();
  const field = document.getElementById("edit-profile-swap-bio-input");
  const text = field ? field.value : "";
  const parsed = swapBioAction({ swapBio: text });
  if (!parsed || parsed.error || swapBioBytes(text) > HCS_MESSAGE_MAX_BYTES) {
    toast.error(HCS_TOO_LONG);
    return;
  }
  if (!signer) {
    toast.error("Connect wallet first");
    return;
  }
  try {
    const topicId = "0.0.9759201";
    const message = swapBioMessage(parsed.text);
    toast.info("Confirm in wallet 👛");
    const receipt = await sendMessage(topicId, message);
    console.log("Swap bio updated successfully:", receipt);
    showOwnProfile(bareAccount(connectedAccount) || connectedAccount, { swapBio: parsed.text });
    showProfileSwapBio();
    debounce(loadAllData(), 10000);
  } catch (error) {
    console.error("Error updating swap bio:", error);
    toast.error("Swap bio not saved");
  }
});

function profileTopicFromInput() {
  const field = document.getElementById("edit-profile-topic-input");
  const raw = field ? field.value.trim() : "";
  const domainEntry = loadedDomains.find(entry => entry.domain === raw.toLowerCase());
  if (domainEntry && domainEntry.lastMessage && domainEntry.lastMessage.topic) {
    return domainEntry.lastMessage.topic;
  }
  return raw;
}

function showProfileTopic() {
  const label = document.getElementById("loaded-profile-topic");
  const row = document.getElementById("profile-topic-status");
  const clear = document.getElementById("clear-profile-topic");
  if (!label) return;
  const topic = connectedAccount && profileTopics[connectedAccount];
  label.textContent = topic ? topic : "No topic connected.";
  if (row) row.classList.toggle("is-empty", !topic);
  if (clear) clear.hidden = !topic;
}

async function clearConnectedTopic() {
  try {
    await removeProfileTopic();
    showProfileTopic();
  } catch (error) {
    console.error("remove topic failed", error);
  }
}

document.addEventListener("profiles-loaded", showProfileTopic);
document.getElementById("Edit_Profile").addEventListener("click", showProfileTopic);

document.getElementById("connect-profile-topic").addEventListener("click", async (event) => {
  event.stopPropagation();
  try {
    const connected = await connectProfileTopic(profileTopicFromInput());
    if (!connected) return;
    const field = document.getElementById("edit-profile-topic-input");
    if (field) field.value = "";
    showProfileTopic();
  } catch (error) {
    console.error("connect topic failed", error);
  }
});

document.getElementById("remove-profile-topic").addEventListener("click", async (event) => {
  event.stopPropagation();
  await clearConnectedTopic();
});

document.getElementById("clear-profile-topic").addEventListener("click", async (event) => {
  event.stopPropagation();
  await clearConnectedTopic();
});

// Pin the account's Ed25519 public key to its connected topic. The E2EE chat
// scans topic history newest-first for this message shape, so re-pinning
// simply replaces the old key.
document.getElementById("pin-profile-public-key").addEventListener("click", async (event) => {
  event.stopPropagation();
  try {
    if (!signer) {
      toast.error("Connect wallet first");
      return;
    }
    const home = connectedAccount && profileTopics[connectedAccount];
    if (!home) {
      toast.error("Connect a topic in Edit profile first");
      return;
    }
    const keyField = document.getElementById("edit-profile-public-key-input");
    const key = keyField.value.trim();
    if (!/^[0-9a-f]+$/i.test(key) || key.length < 64 || key.length % 2 !== 0) {
      toast.error("Enter the public key as hex (64+ characters)");
      return;
    }
    toast.info("Confirm in wallet 👛");
    const receipt = await sendMessage(home, JSON.stringify({ publicKey: key }));
    console.log("Public key pinned to", home, ":", receipt);
    keyField.value = "";
    keyField.dispatchEvent(new Event("input"));
    toast.success("Public key pinned");
  } catch (error) {
    console.error("Error pinning public key:", error);
  }
});

 document.getElementById("button_for_topic_bio").addEventListener("click", async (event) => {
   event.stopPropagation();
   const inputValue = document.getElementById("topic-bio-input").value;
   if (!signer) {
     toast.error("Connect wallet first");
     return;
   }
   if (!inputValue) {
     toast.error("Please enter a topic bio.");
     return;
   }
   if (inputValue.length > 256) {
     toast.error("Please enter a topic bio with 256 characters or less.");
     return;
   }
   try {
     const userInput = document.getElementById("input-field-topic-id-bio").value.toLowerCase();
     const domainEntry = loadedDomains.find(entry => entry.domain === userInput);
     const topicId = (domainEntry && domainEntry.lastMessage)
       ? domainEntry.lastMessage.topic
       : userInput;
     if (!topicId) {
       toast.error("Please enter a Topic ID or domain.");
       return;
     }
     const messageData = {
       data: {
         topic_bio: [inputValue],
       },
     };
     const message = JSON.stringify(messageData);
     toast.info("Confirm in wallet 👛");
     const receipt = await sendMessage(
       topicId,
       message
     );
     console.log("Topic topic_bio updated successfully:", receipt);
     document.getElementById("topic-bio-input").value = "";
     document.getElementById("char-counter-topic-bio").textContent = "0/256";

     debounce(handleAllMessages(), 10000);

   } catch (error) {
     console.error("Error updating topic topic_bio:", error);
   }
 });

 