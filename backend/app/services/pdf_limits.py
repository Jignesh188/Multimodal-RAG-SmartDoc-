"""Shared PDF provider budgets. Long waits belong to the durable workflow."""
import time
from datetime import datetime, timezone

from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError

from app.core.database import mongo_manager


class RetryLater(Exception):
    def __init__(self, seconds):
        self.seconds = max(1, int(seconds))


class BudgetWait(RetryLater):
    """Local pacing does not count as a provider failure."""


async def reserve_calls(provider, limit):
    if not limit:
        return
    minute = int(time.time()) // 60
    reset = (minute + 1) * 60
    try:
        await mongo_manager.db.rate_limits.find_one_and_update(
            {"_id": f"pdf:{provider}:{minute}", "count": {"$lt": limit}},
            {"$inc": {"count": 1}, "$setOnInsert": {"expires_at": datetime.fromtimestamp(reset + 60, timezone.utc)}},
            upsert=True, return_document=ReturnDocument.AFTER,
        )
    except DuplicateKeyError:
        raise BudgetWait(reset - time.time() + 1) from None
