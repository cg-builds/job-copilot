## cg-builds.com Job Copilot page

**The problem**
You read a job post and think, I can do this. Then you reach the requirements list and talk yourself out of it. You lose a job you could have done, and the company loses a good candidate without ever knowing.

My first version of Job Copilot made the same mistake. It scored me against that list.

**What I built**
Job Copilot now reads the whole posting and asks one question: can you do this job day to day?

It lists the duties you've already done, with the line from your resume that shows it. It lists the duties that would be new. Years, degrees and specific tools go on a wish list, and they never drop a job on their own.

Only real dealbreakers drop a job: on-site work far from home, coding as the main daily work, a senior title, heavy travel. Each one is quoted from the posting.

**How it works**
It pulls roles from Greenhouse, Lever and Ashby boards, the YC job board and a few remote job APIs. When a posting links to a company board it hasn't seen, it adds that board on its own.

The reading runs on a local model on my PC, so the posting and my resume stay on my machine. The app checks every quote the model gives against the posting and the resume, then works out the verdict itself.

**Results**
I tested it on 48 real roles that had been read and sorted in a separate, careful review. It agreed on which to keep and which to drop on 46 of the 48.

The old score, which counted requirements, put 13 of the 28 good roles below its cutoff.

**What I learned**
The first rules were too strict. Two new duties dropped a job, and that threw out five good roles. I moved the line to four. Then I saw the model miss some "Workplace: On-site" lines, so that check moved into plain code. The model does the reading; code handles the rules that should never vary.

