package core

import "slices"

// guestQueuedCountLocked counts pending_approval and queued tracks owned by memberID.
func (s *RoomState) guestQueuedCountLocked(memberID string) int {
	count := 0
	for _, item := range s.queue {
		if item.AddedBy == memberID && (item.Status == QueueStatusQueued || item.Status == QueueStatusPending) {
			count++
		}
	}
	return count
}

func (s *RoomState) hasDuplicateTrackLocked(trackURI string) bool {
	if s.nowPlaying.TrackURI != nil && *s.nowPlaying.TrackURI == trackURI {
		return true
	}
	for _, item := range s.queue {
		if item.TrackURI == trackURI {
			return true
		}
	}
	return false
}

func (s *RoomState) lockedItemLocked() *QueueItem {
	for i := range s.queue {
		if s.queue[i].Status == QueueStatusLocked {
			return &s.queue[i]
		}
	}
	return nil
}

// LockedItem returns a copy of the currently locked head item, if any.
func (s *RoomState) LockedItem() (QueueItem, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	item := s.lockedItemLocked()
	if item == nil {
		return QueueItem{}, false
	}
	return item.Clone(), true
}

// NextDispatchableItem returns the first unlocked queued item if no item is currently locked.
func (s *RoomState) NextDispatchableItem() (QueueItem, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.lockedItemLocked() != nil {
		return QueueItem{}, false
	}
	for i := range s.queue {
		if s.queue[i].Status == QueueStatusQueued {
			return s.queue[i].Clone(), true
		}
	}
	return QueueItem{}, false
}

// normalizeQueueOrder keeps locked head first, then queued, then pending_approval.
func (s *RoomState) normalizeQueueOrderLocked() {
	var locked, queued, pending []QueueItem
	for _, item := range s.queue {
		switch item.Status {
		case QueueStatusLocked:
			locked = append(locked, item)
		case QueueStatusPending:
			pending = append(pending, item)
		default:
			queued = append(queued, item)
		}
	}
	s.queue = slices.Concat(locked, queued, pending)
}

// AddToQueue appends a track and bumps queueRevision.
func (s *RoomState) AddToQueue(item QueueItem) QueueItem {
	s.mu.Lock()
	defer s.mu.Unlock()
	if item.ID == "" {
		item.ID = "q-" + randomHex(6)
	}
	if item.Status == "" {
		item.Status = QueueStatusQueued
	}
	if item.Source == "" {
		item.Source = QueueSourceOpenJam
	}
	if item.AddedAt == 0 {
		item.AddedAt = nowSec()
	}
	if item.SkipVotes == nil {
		item.SkipVotes = []string{}
	}
	s.queue = append(s.queue, item)
	s.normalizeQueueOrderLocked()
	s.queueRevision++
	return item.Clone()
}

// GetQueueItem returns a copy of the queue item with id.
func (s *RoomState) GetQueueItem(id string) (QueueItem, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, item := range s.queue {
		if item.ID == id {
			return item.Clone(), true
		}
	}
	return QueueItem{}, false
}

// ApproveQueueItem transitions a pending_approval item to queued.
func (s *RoomState) ApproveQueueItem(id, actorID string) (QueueItem, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.queue {
		if s.queue[i].ID == id && s.queue[i].Status == QueueStatusPending {
			s.queue[i].Status = QueueStatusQueued
			s.queue[i].ApprovedBy = strPtr(actorID)
			s.queue[i].UpdatedBy = strPtr(actorID)
			s.normalizeQueueOrderLocked()
			s.queueRevision++
			return s.queue[i].Clone(), true
		}
	}
	return QueueItem{}, false
}

// MarkItemLocked marks the head queued item as locked after JIT dispatch to Spotify Connect.
func (s *RoomState) MarkItemLocked(id string, now float64) (QueueItem, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if now <= 0 {
		now = nowSec()
	}
	for i := range s.queue {
		if s.queue[i].ID == id {
			s.queue[i].Status = QueueStatusLocked
			ts := now
			s.queue[i].DispatchedAt = &ts
			s.normalizeQueueOrderLocked()
			s.queueRevision++
			return s.queue[i].Clone(), true
		}
	}
	return QueueItem{}, false
}

// UnlockStaleLockedItem returns a locked track back to queued if it stayed locked past StaleLockTimeoutSec.
func (s *RoomState) UnlockStaleLockedItem(now float64) (QueueItem, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if now <= 0 {
		now = nowSec()
	}
	for i := range s.queue {
		if s.queue[i].Status != QueueStatusLocked || s.queue[i].DispatchedAt == nil {
			continue
		}
		if now-*s.queue[i].DispatchedAt >= StaleLockTimeoutSec {
			s.queue[i].Status = QueueStatusQueued
			s.queue[i].DispatchedAt = nil
			s.normalizeQueueOrderLocked()
			s.queueRevision++
			return s.queue[i].Clone(), true
		}
	}
	return QueueItem{}, false
}

// RemoveQueueItem deletes an unlocked queue item. Locked items are never removed here.
func (s *RoomState) RemoveQueueItem(id string) (QueueItem, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.queue {
		if s.queue[i].ID == id {
			if s.queue[i].Status == QueueStatusLocked {
				return QueueItem{}, false
			}
			removed := s.queue[i].Clone()
			s.queue = slices.Delete(s.queue, i, i+1)
			s.queueRevision++
			return removed, true
		}
	}
	return QueueItem{}, false
}

// ClearQueue removes queued (and optionally pending_approval) items, preserving any locked head item.
func (s *RoomState) ClearQueue(includePending bool) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := make([]QueueItem, 0, len(s.queue))
	removed := 0
	for _, item := range s.queue {
		if item.Status == QueueStatusLocked {
			kept = append(kept, item)
			continue
		}
		if item.Status == QueueStatusPending && !includePending {
			kept = append(kept, item)
			continue
		}
		removed++
	}
	if removed > 0 {
		s.queue = kept
		s.queueRevision++
	}
	return removed
}

// MoveQueueItem moves an unlocked queued item to targetIdx within the queued slice.
func (s *RoomState) MoveQueueItem(id string, targetIdx int, actorID string) (QueueItem, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var locked, queued, pending []QueueItem
	srcIdx := -1
	var target QueueItem
	for _, item := range s.queue {
		switch item.Status {
		case QueueStatusLocked:
			locked = append(locked, item)
		case QueueStatusPending:
			pending = append(pending, item)
		default:
			if item.ID == id {
				srcIdx = len(queued)
				target = item
			} else {
				queued = append(queued, item)
			}
		}
	}
	if srcIdx < 0 {
		return QueueItem{}, false
	}
	if targetIdx < 0 {
		targetIdx = 0
	}
	if targetIdx > len(queued) {
		targetIdx = len(queued)
	}
	target.UpdatedBy = strPtr(actorID)
	queued = slices.Insert(queued, targetIdx, target)
	s.queue = slices.Concat(locked, queued, pending)
	s.queueRevision++
	return target.Clone(), true
}

// PlayNextQueueItem moves an unlocked queued item to index 0 of the queued slice.
func (s *RoomState) PlayNextQueueItem(id, actorID string) (QueueItem, bool) {
	return s.MoveQueueItem(id, 0, actorID)
}

// ReorderQueue applies a full ordered list of unlocked queued IDs with optimistic concurrency.
// Returns (newRevision, ok, revisionConflict).
func (s *RoomState) ReorderQueue(orderedIDs []string, expectedRevision *int, actorID string) (int, bool, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if expectedRevision != nil && *expectedRevision != s.queueRevision {
		return s.queueRevision, false, true
	}
	var locked, pending []QueueItem
	queuedByID := make(map[string]QueueItem)
	queuedOrder := make([]string, 0)
	for _, item := range s.queue {
		switch item.Status {
		case QueueStatusLocked:
			locked = append(locked, item)
		case QueueStatusPending:
			pending = append(pending, item)
		default:
			queuedByID[item.ID] = item
			queuedOrder = append(queuedOrder, item.ID)
		}
	}
	seen := make(map[string]bool, len(orderedIDs))
	newQueued := make([]QueueItem, 0, len(queuedOrder))
	for _, id := range orderedIDs {
		if seen[id] {
			continue
		}
		item, ok := queuedByID[id]
		if !ok {
			continue
		}
		seen[id] = true
		item.UpdatedBy = strPtr(actorID)
		newQueued = append(newQueued, item)
	}
	for _, id := range queuedOrder {
		if !seen[id] {
			newQueued = append(newQueued, queuedByID[id])
		}
	}
	s.queue = slices.Concat(locked, newQueued, pending)
	s.queueRevision++
	return s.queueRevision, true, false
}

// MarkTrackStarted pops the matching locked (or head queued) item when Spotify starts playing trackURI.
func (s *RoomState) MarkTrackStarted(trackURI string) bool {
	if trackURI == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.queue {
		if s.queue[i].Status == QueueStatusLocked && s.queue[i].TrackURI == trackURI {
			s.queue = slices.Delete(s.queue, i, i+1)
			s.queueRevision++
			return true
		}
	}
	for i := range s.queue {
		if s.queue[i].Status == QueueStatusQueued && s.queue[i].TrackURI == trackURI {
			s.queue = slices.Delete(s.queue, i, i+1)
			s.queueRevision++
			return true
		}
	}
	return false
}

// SyncAutoplayPreview replaces the read-only autoplay preview list if changed.
func (s *RoomState) SyncAutoplayPreview(entries []AutoplayTrack) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(entries) == len(s.autoplayPreview) {
		same := true
		for i := range entries {
			if entries[i].TrackURI != s.autoplayPreview[i].TrackURI {
				same = false
				break
			}
		}
		if same {
			return false
		}
	}
	s.autoplayPreview = make([]AutoplayTrack, len(entries))
	copy(s.autoplayPreview, entries)
	return true
}

func (s *RoomState) queuePayloadLocked(member *Member) QueuePayload {
	privileged := member == nil || isPrivileged(*member)
	items := make([]QueueItem, 0, len(s.queue))
	var lockedID string
	for _, item := range s.queue {
		if item.Status == QueueStatusLocked && lockedID == "" {
			lockedID = item.ID
		}
		if item.Status == QueueStatusPending && !privileged && item.AddedBy != member.MemberID {
			continue
		}
		items = append(items, item.Clone())
	}
	preview := make([]AutoplayTrack, len(s.autoplayPreview))
	copy(preview, s.autoplayPreview)
	return QueuePayload{
		Revision:        s.queueRevision,
		Items:           items,
		LockedItemID:    strPtr(lockedID),
		AutoplayPreview: preview,
	}
}

// QueuePayload returns the queue view authorized for member (nil for host/admin).
func (s *RoomState) QueuePayload(member *Member) QueuePayload {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.queuePayloadLocked(member)
}
