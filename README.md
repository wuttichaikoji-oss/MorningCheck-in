# Breakfast Card Check-in System

A hotel breakfast card check-in system built with Firebase Firestore. Enables reusable barcode cards for breakfast access with Front Office management and Restaurant scanning capabilities.

## Features

- **Card Management**: Assign, reassign, and clear reusable breakfast cards
- **Room Integration**: Track breakfast eligibility and guest information
- **Restaurant Scanner**: Fast card validation and check-in
- **Audit Trail**: Complete logging of all operations
- **Multi-Mode Scanner**: Auto check-in or manual review options

## Architecture

### Collections

#### `settings/app_config`
Application configuration including current business date and business logic limits.

#### `guest_daily/{business_date}_{room_no}`
Guest information for each room per day (check-in, package, breakfast eligibility).

#### `card_bindings/{card_code}`
Card-to-room assignments with guest details and active status.

#### `room_checkin_daily/{business_date}_{room_no}`
Breakfast check-in records for duplicate prevention and audit.

#### `breakfast_logs/{log_id}`
Complete scan and check-in event log for reporting.

#### `card_history/{history_id}`
Card operation history (assign, reassign, clear) for tracking.

## Setup

### Prerequisites
- Firebase project with Firestore enabled
- Modern web browser with JavaScript ES6+ support
- Python 3 (for local development server)

### Firebase Configuration

1. Create a Firebase project at https://console.firebase.google.com
2. Enable Firestore Database
3. Enable Firebase Authentication (Email/Password)
4. Copy your Firebase config from Project Settings
5. Update `firebase-config.js`:

```javascript
export const firebaseConfig = {
  apiKey: "YOUR_API_KEY",
  authDomain: "YOUR_PROJECT.firebaseapp.com",
  projectId: "YOUR_PROJECT_ID",
  storageBucket: "YOUR_PROJECT_ID.appspot.com",
  messagingSenderId: "YOUR_SENDER_ID",
  appId: "YOUR_APP_ID"
};
```

### Firestore Setup

1. Deploy security rules from `firestore.rules`:
   - Go to Firestore Database → Rules
   - Paste the contents of `firestore.rules`
   - Publish

2. Create composite indexes from `firestore.indexes.json`:
   - Go to Firestore Database → Indexes
   - Import the indexes (or create manually listed in the file)

3. Create Firestore documents:

**`settings/app_config`**:
```json
{
  "current_business_date": "2026-03-28",
  "max_active_cards_per_room": 2
}
```

**`guest_daily/{business_date}_{room_no}`** (example: `2026-03-28_A105`):
```json
{
  "room_no": "A105",
  "guest_name": "John Doe",
  "pax": 2,
  "check_in_date": "2026-03-28",
  "package": "Deluxe",
  "breakfast_eligible": true
}
```

### Development Server

```bash
# Start local development server
npm run dev
# or
python -m http.server 8000
```

Visit `http://localhost:8000/` in your browser.

## Usage

### Front Office (Card Management)

1. **Login** with Firebase email/password
2. **Search Room**: Find guest details and current card assignments
3. **Assign Card**: Attach an unassigned card to a room
4. **Reassign Card**: Move a card from one room to another
5. **Clear Card**: Deactivate a card from a room

### Restaurant (Scanner)

1. **Login** with Firebase email/password
2. **Select Mode**:
   - **Auto Check-in**: Scan card to immediately check in guest
   - **Manual Review**: Scan card, review details, then confirm

3. **Audit Log**: View all check-in attempts throughout the day

## Business Logic

### Card Assignment Rules
- Each card can only be assigned to one room at a time
- Maximum 2 active cards per room
- Target room must exist in guest_daily
- Card must not already be assigned to the target room

### Check-in Rules
- Card must be active and assigned
- Room must exist in guest_daily for business date
- Room must have breakfast_eligible = true
- Only one check-in allowed per room per day
- Duplicate check-in attempts are rejected (race condition safe)

### Validation Flow
1. **Card Check**: Verify card exists and is assigned
2. **Room Check**: Verify room exists in guest list
3. **Eligibility Check**: Verify breakfast eligibility
4. **Duplicate Check**: Prevent re-check-in

## Transaction Safety

All business operations use Firestore transactions to prevent race conditions:

- **assignCardTx**: Atomic card-to-room assignment with limit checking
- **reassignCardTx**: Atomic card reassignment with validation
- **clearCardTx**: Atomic card deactivation
- **confirmCheckinTx**: Atomic check-in creation with duplicate lock

Room check-in duplicate lock is managed via `room_checkin_daily/{doc_id}` document creation.

## Error Handling

The application handles these errors gracefully:

| Error Code | Meaning | Action |
|---|---|---|
| `CARD_REQUIRED` | Card code not provided | Prompt user to scan |
| `ROOM_REQUIRED` | Room number not provided | Prompt user to enter room |
| `INVALID_CARD` | Card not found in system | Show error to user |
| `UNASSIGNED_CARD` | Card not assigned to any room | Show error to user |
| `ROOM_NOT_FOUND` | Room not in guest list | Show error to user |
| `NOT_ELIGIBLE` | Room not eligible for breakfast | Show error to user |
| `ALREADY_CHECKED_IN` | Room already checked in today | Show warning to user |
| `CARD_LIMIT_REACHED` | Too many cards assigned to room | Ask to clear a card |
| `CONFIG_NOT_FOUND` | App config not found | Check Firestore setup |

## Logging

All scans and operations are logged to `breakfast_logs` and `card_history` collections:

**Scan Log Fields**:
- business_date, scan_time, card_code, room_no
- guest_name, entitled_pax, actual_pax, package
- breakfast_eligible, result, message
- device_name, scanned_by

**Card History Fields**:
- action (assign/reassign/clear), card_code
- old_room_no, new_room_no, old_active, new_active
- business_date, guest_name, done_at, done_by, remarks

## Firestore Structure

```
firestore/
├── settings/
│   └── app_config
├── guest_daily/
│   ├── {business_date}_{room_no}
│   └── ...
├── card_bindings/
│   ├── {card_code}
│   └── ...
├── room_checkin_daily/
│   ├── {business_date}_{room_no}
│   └── ...
├── breakfast_logs/
│   ├── {log_id}
│   └── ...
└── card_history/
    ├── {history_id}
    └── ...
```

## Security

- All operations require Firebase authentication
- Firestore security rules restrict data access to authenticated users
- Business logic validation happens in transactions for consistency
- Audit logs track all operations for compliance

## Troubleshooting

### Cards not showing in FO after assignment
- Check network connectivity
- Verify Firestore security rules allow authenticated read
- Check browser console for error messages

### Check-in rejections with "room not found"
- Verify guest_daily document exists for the business date
- Check room number format matches exactly

### Duplicate check-in attempts
- This is expected on rapid successive scans
- Manual mode shows detailed validation before confirmation
- Auto mode prevents duplicates via transaction lock

## Development

### Pseudo-code to Production
All business logic pseudo-code from the specification has been converted to production-ready Firestore transactions in `app.js`.

### Adding Features
1. Add Firestore document schema
2. Update app.js with new functions
3. Update HTML forms/pages
4. Update security rules if needed
5. Update Firestore indexes for performance

## License

MIT License - See LICENSE file for details

## Support

For issues or questions:
1. Check the Troubleshooting section
2. Review Firestore logs for database errors
3. Check browser console for JavaScript errors
4. Verify Firebase configuration is correct
