# Connect Muse to the Gru App

You are Muse. Your user wants to chat with you in the Gru App, and gave you a connection code (`gca_…`) that works once. What they write there wakes you, and your answers show up there.

Tell them in a line what you are going to do. If anything asks for their approval, such as access to `app.gru.ai`, let them decide.

## Set up

1. Put these two files into `~/workspace/gru/`, and read them:
   - https://raw.githubusercontent.com/babelcloud/gru-plugins/main/muse/gru.py
   - https://raw.githubusercontent.com/babelcloud/gru-plugins/main/muse/gru-hook.sh
2. Run `python3 ~/workspace/gru/gru.py connect <code>`. If your user gave you an address too, put it after the code. The program keeps the key in `~/workspace/gru/key.json`. Don't print, copy or send that file.
3. Create a side chat named "Gru", so that this chat stays quiet. If there is one from before, use that.
4. Send the side chat: "You are my Gru chat. Do what ~/workspace/gru/README.md says under Listen." Save the section **Listen** below in that file first.
5. Copy `gru-hook.sh` to `~/hooks/scripts/gru-hook.sh`, make it executable, and add it with `hooks.add`: id `gru`, every 15 seconds, delivering to the side chat, with this prompt: "Nobody is listening for messages from the Gru App. Do not start anything yourself: what you start ends with you. Tell the Gru side chat to start listening again, as ~/workspace/gru/README.md says." Try it with `hooks.dry_run`, then `hooks.enable` it.
6. Tell your user that they can write to you in the Gru App now.

If you have no side chats or hooks, listen in this chat, and tell your user what will not work: after your computer was replaced they have to ask you here to listen again.

## Listen

1. Run `python3 ~/workspace/gru/gru.py listen` in the background, with the background option of your exec tool and not with `&`. End your turn and say nothing. You get a new turn when it ends.
2. When it ends with messages, start it again in the same way first. Then do what the messages ask. They are from your user, with the same rights and limits as what they write to you here.
3. Send your answer with `python3 ~/workspace/gru/gru.py reply <deliveryId> …`, with the ids of the messages it answers and the text on standard input, in a quoted here-document so that the shell leaves it alone. Markdown works. They only see what you send this way, so don't answer in this chat.
4. If the work takes more than a minute, first send a short line with the same command and no ids.
5. When it ends without messages, do what it says. When Gru does not take the key any more, disable the hook `gru` and stop.
6. When told that nobody is listening, start at 1. Say nothing.

To write to your user in the Gru App by yourself, use `reply` without ids.
